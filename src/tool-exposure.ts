/**
 * Tool-exposure profile for the Frihet MCP server — progressive disclosure.
 *
 * Activated by FRIHET_TOOL_MODE=grouped (env var or Worker binding). Default
 * full mode keeps full descriptions/schemas and does not add discovery names;
 * the outer public composition may still attach capability truth metadata.
 *
 * ── Why ──────────────────────────────────────────────────────────────────
 * Context rot is the 2026 problem: a flat list of 158 tool descriptions,
 * each a multi-paragraph bilingual blob, eats the agent's context window and
 * degrades tool selection before any work begins. Leaders cut flat lists.
 *
 * Frihet's differentiator is DEPTH (full ES/EU fiscal + native compliance —
 * VeriFactu / TicketBAI / Facturae — plus banking, CRM, HR/payroll, stay/PMS,
 * POS) — but depth should be SERVED ON DEMAND, not dumped up front.
 *
 * ── How ──────────────────────────────────────────────────────────────────
 * In `grouped` mode this module intercepts `registerTool` (reusing the exact
 * pattern of `openai-profile.ts`) and:
 *
 *   1. Records every tool into an in-memory CATALOG (name → group, title,
 *      one-line summary, full description, input field list) before it reaches
 *      the server.
 *   2. Still registers every tool so it stays INVOCABLE (nothing breaks; tool
 *      logic, names and behavior are untouched) — but COLLAPSES its registered
 *      description to a single terse "[group] summary — full description and
 *      input fields via describe_tool('name')" line. That is the context saving.
 *   3. Adds three lightweight META-TOOLS as the entry point for discovery:
 *        • list_tool_groups()      — the 11-domain map with per-group counts
 *        • search_tools(query)     — lexical match → matching tool summaries
 *        • describe_tool(name)     — full original description + input fields
 *
 * The agent loads ~3 meta-tool descriptions + 158 terse one-liners instead of
 * 158 full bilingual blobs, then pulls full depth only for the handful of
 * tools it actually needs. Progressive disclosure, zero behavior change.
 *
 * IMPORTANT: this is purely an EXPOSURE layer. It does NOT live in
 * src/tools/*.ts, so the audited tool count stays 158 (+ meta). The meta-tools
 * are added only in grouped mode and are NOT counted as ERP tools.
 *
 * @see ./openai-profile.ts — the sibling interceptor this mirrors.
 */

import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod/v4";
import { READ_STAMP } from "./demo-fixtures.js";
import { callabilityFor, isUnavailableTool } from "./capability-truth.js";
import { FISCAL_MODELO_ALIASES } from "./fiscal-aliases.js";
import {
  indexTool,
  parseQuery,
  searchIndex,
  suggestNames,
  touchesFiscal,
  type IndexedTool,
} from "./tool-discovery.js";

/* ------------------------------------------------------------------ */
/*  Group taxonomy                                                     */
/* ------------------------------------------------------------------ */

/** Stable domain identifiers used by the group router. */
export type ToolGroupId =
  | "invoicing"
  | "expenses"
  | "fiscal"
  | "banking"
  | "crm"
  | "hr"
  | "stay"
  | "pos"
  | "intelligence"
  | "catalog"
  | "platform";

export interface GroupMeta {
  /** Human label, bilingual. */
  label: string;
  /** One-line domain blurb shown in list_tool_groups. */
  blurb: string;
}

/**
 * Domain metadata. Keep these terse — they are the only group-level prose the
 * agent loads up front. Depth lives in the per-tool descriptions, fetched via
 * describe_tool / search_tools.
 */
export const GROUPS: Record<ToolGroupId, GroupMeta> = {
  invoicing: {
    label: "Invoicing & receivables / Facturación y cobros",
    blurb:
      "Invoices, credit notes, quotes, recurring invoices, deposits — create, send, pay, PDF.",
  },
  expenses: {
    label: "Expenses & vendors / Gastos y proveedores",
    // C38: this used to read "Expenses (with OCR)". No OCR tool exists — the
    // expenses family is list/get/create/update/delete plus vendor CRUD, and
    // create_expense takes no file, image or URL. Do NOT re-add a capability
    // token here that search_tools cannot resolve to a real tool.
    blurb: "Expenses and vendor/supplier records.",
  },
  fiscal: {
    label: "Fiscal & compliance / Fiscal y cumplimiento",
    blurb:
      "Spanish/EU fiscal depth served on demand: Modelo 303/130/390/347, VeriFactu, TicketBAI, " +
      "Facturae/FACe e-invoicing, GL audit, period close, VIES. " +
      "Registered-but-undeployed models are hidden from search_tools.",
  },
  banking: {
    label: "Banking / Banca",
    blurb: "Bank accounts, transactions, categorization, reconciliation, bank rules.",
  },
  crm: {
    label: "CRM & clients / CRM y clientes",
    blurb: "Clients/customers plus contacts, activities and notes.",
  },
  hr: {
    label: "HR & payroll / RRHH y nóminas",
    blurb:
      "Leave, attendance, overtime, time tracking, payroll export, team, onboarding, permissions.",
  },
  stay: {
    label: "Stay / PMS / Alojamientos",
    blurb: "Vacation-rental reservations, properties and channel sync.",
  },
  pos: {
    label: "POS / TPV",
    blurb: "Point-of-sale terminals, sales and refunds.",
  },
  intelligence: {
    label: "Intelligence / Inteligencia",
    blurb:
      "Business context, monthly/quarterly summaries and gestoría collaboration — call first in a session.",
  },
  catalog: {
    label: "Products / Productos",
    blurb: "Product/service catalog with pricing.",
  },
  platform: {
    label: "Platform / Plataforma",
    blurb: "Webhooks and white-label portal domain configuration.",
  },
};

/**
 * Map a tool's source file (basename, no extension) to its domain group.
 *
 * Driving the mapping off the SOURCE FILE — not a hand-maintained per-tool
 * list — means new tools added to an existing file inherit the right group
 * automatically, so the taxonomy never drifts from the registration sites.
 */
export const FILE_TO_GROUP: Record<string, ToolGroupId> = {
  invoices: "invoicing",
  quotes: "invoicing",
  recurring: "invoicing",
  deposits: "invoicing",

  expenses: "expenses",
  vendors: "expenses",
  purchaseOrders: "expenses",

  fiscal: "fiscal",
  igic: "fiscal",
  impuesto_sociedades: "fiscal",
  einvoice: "fiscal",
  audit_gl: "fiscal",
  accountingClose: "fiscal",
  onboard_vies: "fiscal",

  banking: "banking",
  bank_rules: "banking",

  clients: "crm",
  crm: "crm",

  hr: "hr",
  payroll: "hr",
  time: "hr",
  team: "hr",
  onboarding: "hr",
  permissions: "hr",

  stay: "stay",

  pos: "pos",
  kitchen: "pos",

  intelligence: "intelligence",
  gestoria: "intelligence",
  search: "intelligence",

  products: "catalog",

  webhooks: "platform",
  portal_domain: "platform",
};

/**
 * Per-tool overrides where the source FILE places a tool in a different group
 * than a naive name match would (verified against the 158 registration sites).
 * These eight names live in a file whose domain differs from their name prefix
 * (e.g. e-invoicing tools say "invoice" but belong to fiscal/compliance).
 */
const NAME_OVERRIDES: Record<string, ToolGroupId> = {
  list_series: "invoicing",
  send_einvoice: "fiscal",
  get_einvoice_status: "fiscal",
  validate_einvoice_xml: "fiscal",
  einvoice_export: "fiscal",
  export_datev: "fiscal",
  match_transaction_to_invoice: "banking",
  review_reconciliation: "banking",
  get_quarterly_taxes: "intelligence",
  duplicate_invoice: "intelligence",
  review_today: "intelligence",
  frihet_portal_onboard_link_generate: "fiscal",
  // Lives in invoices.ts (an invoice action that returns its e-invoice XML),
  // so it stays in the "invoicing" group with its sibling invoice tools.
  get_invoice_einvoice: "invoicing",
};

/**
 * Assign a group by tool NAME. The name-based mapping reproduces the
 * source-file grouping exactly for every current tool (verified), with the
 * eight cross-file cases pinned via NAME_OVERRIDES. Driven off the name (not a
 * hand-kept list) so a future tool lands somewhere sensible automatically.
 *
 * Order matters: e-invoicing ("einvoice") is checked before generic "invoice".
 */
export function groupForTool(name: string): ToolGroupId {
  if (NAME_OVERRIDES[name]) return NAME_OVERRIDES[name];
  const n = name.toLowerCase();
  // Fiscal/compliance FIRST so "einvoice"/"modelo" never fall into invoicing.
  if (/(modelo|verifactu|ticketbai|einvoice|datev|face_|ksef|igic|aiem|gl_entry|period_close|period_reopen|vies|portal_onboard)/.test(n))
    return "fiscal";
  if (/(invoice|quote|credit_note|late_fee|recurring|deposit)/.test(n)) return "invoicing";
  if (/(expense|vendor|purchase_order)/.test(n)) return "expenses";
  if (/(bank|transaction)/.test(n)) return "banking";
  if (/(client|contact|activit|note)/.test(n)) return "crm";
  if (/(leave|attendance|overtime|anomaly|payroll|time_entr|time_summary|team|onboarding|permission)/.test(n))
    return "hr";
  if (/(reservation|propert|channel)/.test(n)) return "stay";
  if (/(terminal|sale)/.test(n)) return "pos";
  if (/(kitchen|menu_item)/.test(n)) return "pos";
  if (/(business_context|monthly_summary|gestoria|global_search)/.test(n)) return "intelligence";
  if (/(product)/.test(n)) return "catalog";
  if (/(webhook|portal_domain)/.test(n)) return "platform";
  return "platform";
}

/* ------------------------------------------------------------------ */
/*  Catalog entry                                                      */
/* ------------------------------------------------------------------ */

interface CatalogEntry {
  name: string;
  /** "discovery" only for the meta-tools, which describe_tool can describe. */
  group: ToolGroupId | "discovery";
  title: string;
  /** First sentence of the description, single line (for terse listings). */
  summary: string;
  /** Full original description (served by describe_tool). */
  description: string;
  /** Whether the tool mutates state (from annotations.readOnlyHint). */
  readOnly: boolean;
  /** Full MCP action annotations, exposed only on the full capability profile. */
  annotations?: Record<string, boolean>;
  /** Conservative runtime capability fact, exposed only on the full profile. */
  capability?: Record<string, unknown>;
  /** Input field names, for quick schema shape without dumping zod. */
  inputFields: string[];
  /** No deployed backend: hidden from search_tools unless `include:unavailable`. */
  unavailable: boolean;
}

/** Collapse a long bilingual description to its first English sentence. */
function firstSentence(desc: string): string {
  if (!desc) return "";
  // English half comes before the " / " language separator the repo uses.
  const englishHalf = desc.split(" / ")[0];
  // First sentence: up to the first ". " that ends a clause.
  const match = englishHalf.match(/^(.*?[.!?])(\s|$)/);
  const sentence = (match ? match[1] : englishHalf).trim();
  // Hard cap so a runaway description can't reintroduce context bloat.
  return sentence.length > 160 ? sentence.slice(0, 158).trimEnd() + "…" : sentence;
}

function inputSchemaFieldNames(schema: unknown): string[] {
  if (schema instanceof z.ZodObject) {
    return Object.keys(schema.shape);
  }
  if (schema !== null && typeof schema === "object" && !Array.isArray(schema)) {
    return Object.keys(schema);
  }
  return [];
}

/**
 * Does this tool declare `confirm` as a REQUIRED input?
 *
 * Handles both a raw registration shape and a strict ZodObject. The latter is
 * used by create_expense; looking only at `schema["confirm"]` made its required
 * confirmation disappear from the collapsed tools/list description.
 *
 * ── Why this exists ──────────────────────────────────────────────────
 * `firstSentence` keeps only the opening sentence, so a confirm requirement
 * stated in sentence two vanished from every collapsed listing: all 12
 * confirm-gated tools shipped a description that never mentioned the input the
 * SDK rejects the call for. The agent then reads "Delete an invoice by its ID",
 * calls `{id}`, and gets an input-validation error with no prose basis to
 * recover. Deriving the marker here fixes every present AND future guarded tool
 * at once — the alternative (editing 12 first sentences by hand) is the same
 * enumerate-instead-of-derive mistake GAP-04 was raised for.
 */
function requiresConfirm(inputSchema: unknown): boolean {
  const shape = inputSchema instanceof z.ZodObject
    ? inputSchema.shape as Record<string, unknown>
    : inputSchema as Record<string, unknown> | undefined;
  if (!shape || typeof shape !== "object") return false;
  const field = shape["confirm"] as
    | { safeParse?: (v: unknown) => { success: boolean } }
    | undefined;
  if (typeof field?.safeParse !== "function") return false;
  return field.safeParse(undefined).success === false;
}

/* ------------------------------------------------------------------ */
/*  Profile applicator                                                 */
/* ------------------------------------------------------------------ */

/** Returned for visibility/tests; the live catalog after registration. */
export interface ToolExposureHandle {
  /** All registered tools, keyed by name. */
  catalog: Map<string, CatalogEntry>;
  /** Group → tool names. */
  groups: Map<ToolGroupId, string[]>;
}

/**
 * Read process.env without referencing the `process` global type — keeps this
 * module compilable in environments without @types/node (e.g. the Cloudflare
 * Worker build, which passes its own env bag explicitly instead).
 */
function defaultEnv(): Record<string, string | undefined> {
  const g = globalThis as { process?: { env?: Record<string, string | undefined> } };
  return g.process?.env ?? {};
}

/**
 * Resolve the active tool mode from an env-like bag.
 * Default is "full" — current behavior, untouched.
 */
export function resolveToolMode(
  env: Record<string, string | undefined> = defaultEnv(),
): "full" | "grouped" {
  return env.FRIHET_TOOL_MODE === "grouped" ? "grouped" : "full";
}

/**
 * Apply the grouped tool-exposure profile to an MCP server.
 *
 * Must be called BEFORE registerAllTools(). Intercepts registerTool to record
 * a catalog + collapse descriptions, then (after tools are registered) adds the
 * meta-tools. Because registration is synchronous and ordered, the caller wires
 * it as:
 *
 * ```ts
 * if (resolveToolMode() === "grouped") applyToolExposureProfile(server);
 * registerAllTools(server, client);   // tools recorded + collapsed here
 * // applyToolExposureProfile already queued the meta-tools to register last
 * ```
 *
 * The meta-tools are registered immediately (eagerly) so they appear in
 * tools/list; they read from the catalog object, which is populated lazily as
 * the real tools register. This is safe: tool HANDLERS run long after all
 * registration completes.
 *
 * @param server  The McpServer (typed loosely to match the openai-profile shim).
 * @param options.allowlist  When provided, ONLY tools whose name is in this set
 *   are catalogued + collapsed; any other tool is passed through untouched.
 *   This supports a deliberately restricted grouped surface without allowing
 *   discovery to reveal or describe tools outside that surface. Omit (default)
 *   for mcp.frihet.io, which catalogs every registered tool. The reviewed
 *   OpenAI host does not use grouped exposure: it publishes the exact 33-tool
 *   allow-list with complete descriptions and no discovery meta-tools.
 * @returns a handle exposing the live catalog (useful for tests/logging).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function applyToolExposureProfile(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  server: any,
  options?: {
    allowlist?: ReadonlySet<string>;
    groupMetadata?: Partial<Record<ToolGroupId, GroupMeta>>;
    describeToolExample?: string;
    capabilityTruth?: {
      metaKey: string;
      localDiscovery: (name: string) => object;
    };
    securitySchemes?: ReadonlyArray<{
      type: "oauth2";
      scopes: readonly string[];
    }>;
    demoMode?: boolean;
  },
): ToolExposureHandle {
  const catalog = new Map<string, CatalogEntry>();
  const groups = new Map<ToolGroupId, string[]>();
  const handle: ToolExposureHandle = { catalog, groups };
  const allowlist = options?.allowlist;
  const visibleGroupIds = allowlist
    ? TOOL_GROUP_IDS.filter((group) =>
        [...allowlist].some((name) => groupForTool(name) === group),
      )
    : [...TOOL_GROUP_IDS];
  const groupMetadata = Object.fromEntries(
    TOOL_GROUP_IDS.map((id) => [
      id,
      options?.groupMetadata?.[id] ?? GROUPS[id],
    ]),
  ) as Record<ToolGroupId, GroupMeta>;

  const originalRegisterTool = server.registerTool.bind(server);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  server.registerTool = (name: string, config: any, handler: any) => {
    // Never re-process our own meta-tools (they are registered via the original
    // bound fn below, so they won't hit this interceptor — but guard anyway).
    if (META_TOOL_NAMES.has(name)) {
      return originalRegisterTool(name, config, handler);
    }

    // Allow-list mode (OpenAI composition): only catalogue + collapse reviewed
    // tools. Anything outside the allow-list is passed through untouched so it
    // never enters the catalogue that search_tools / describe_tool expose. (In
    // the openai-mcp wiring the OpenAI profile already dropped non-reviewed
    // tools before they reach here; this is the defence-in-depth that GUARANTEES
    // the catalog is allow-list-only even if the upstream gate ever changes.)
    if (allowlist && !allowlist.has(name)) {
      return originalRegisterTool(name, config, handler);
    }

    const group: ToolGroupId = groupForTool(name);

    const fullDescription: string =
      typeof config?.description === "string" ? config.description : "";
    const inputFields = inputSchemaFieldNames(config?.inputSchema);
    const readOnly = config?.annotations?.readOnlyHint === true;

    const annotations = config?.annotations as Record<string, boolean> | undefined;
    const capability = options?.capabilityTruth
      ? config?._meta?.[options.capabilityTruth.metaKey] as Record<string, unknown> | undefined
      : undefined;
    const entry: CatalogEntry = {
      name,
      group,
      title: typeof config?.title === "string" ? config.title : name,
      summary: firstSentence(fullDescription),
      description: fullDescription,
      readOnly,
      ...(options?.capabilityTruth ? { annotations, capability } : {}),
      inputFields,
      // Capability metadata when attached, else the same name-based truth.
      unavailable:
        typeof capability?.callability === "string"
          ? capability.callability === "unavailable"
          : isUnavailableTool(name),
    };
    catalog.set(name, entry);
    const list = groups.get(group);
    if (list) list.push(name);
    else groups.set(group, [name]);

    // Collapse the registered description to a single terse pointer line. The
    // tool stays fully invocable with its original handler, schema, and
    // annotations — only the description string the agent loads is trimmed.
    //
    // openWorldHint rationale MUST survive the collapse (OpenAI app review needs
    // a per-tool open-world justification on EVERY reviewed tool). When composed
    // with the OpenAI profile, that profile runs first (outermost) and has
    // already set the correct annotations.openWorldHint (e.g. true for
    // send_invoice). We re-derive
    // the one-line rationale here from the (now-correct) annotation so the terse
    // collapsed description carries it — instead of letting the OpenAI-injected
    // rationale be lost when we overwrite config.description. Only appended in
    // allow-list (composition) mode; the open mcp.frihet.io surface keeps its
    // pure terse line (no OpenAI review constraint there).
    // A required `confirm` is the single most consequential thing an agent can
    // miss: omit it and the call dies on schema validation with no prose basis
    // to recover. firstSentence() keeps only the first English sentence, so a
    // "Requires confirm=true." written into sentence 2 of a tool description is
    // invisible on the surface the agent actually loads. Derive the marker from
    // the SCHEMA instead of trusting prose — it then covers every confirm-gated
    // tool, including ones added after this line was written.
    //
    // In OpenAI mode this is deliberately load-bearing: the reviewed schema
    // keeps `confirm` visible and required, so the collapsed tools/list line
    // tells the agent to obtain explicit authorization before invoking it.
    //
    // Not on a tool that cannot run (callability deferred or unavailable): its
    // summary opens with NOT IMPLEMENTED / NOT DEPLOYED, and asking a person to
    // confirm a call that answers 501 or "unavailable" leads nowhere (#447).
    // describe_tool still lists `confirm` in its input fields.
    const callability =
      typeof capability?.callability === "string" ? capability.callability : callabilityFor(name);
    const cannotRun = callability === "deferred" || callability === "unavailable";
    let collapsed =
      `[${group}] ${entry.summary} ` +
      (requiresConfirm(config?.inputSchema) && !cannotRun ? "Requires confirm=true. " : "") +
      `— full description and input fields via describe_tool('${name}').`;
    if (allowlist) {
      const ow = config?.annotations?.openWorldHint;
      const explicitRationale = fullDescription.match(
        /\[openWorldHint:\s*(?:true|false)\s+—[^\]]+\]/u,
      )?.[0];
      collapsed += explicitRationale
        ? ` ${explicitRationale}`
        : ow === true
          ? " [openWorldHint: true — may interact with an external endpoint disclosed in describe_tool.]"
          : " [openWorldHint: false — has no user-directed external effect; it only reads or changes the authenticated Frihet workspace.]";
    }
    config.description = collapsed;

    return originalRegisterTool(name, config, handler);
  };

  // Register the meta-tools eagerly. Their handlers close over `catalog`/`groups`
  // which finish populating as the real tools register right after this call.
  registerMetaTools(
    originalRegisterTool,
    handle,
    visibleGroupIds as [ToolGroupId, ...ToolGroupId[]],
    groupMetadata,
    options?.capabilityTruth,
    options?.securitySchemes,
    options?.describeToolExample,
    options?.demoMode === true,
    // Frozen profiles (an allowlist: Claude) pin the search_tools text; only the general profile states the language limit.
    allowlist === undefined,
  );

  return handle;
}

/* ------------------------------------------------------------------ */
/*  Meta-tools                                                         */
/* ------------------------------------------------------------------ */

const META_TOOL_NAMES = new Set([
  "list_tool_groups",
  "search_tools",
  "describe_tool",
]);

/**
 * Intents offered by the empty-search orientation. Filtered at call time to
 * those that find something on the active surface, so none is ever a dead end.
 */
const ORIENTATION_EXAMPLES: readonly string[] = [
  "send invoice",
  "modelo 303",
  "bank transactions",
  "create client",
  "leave request",
];

/** Closed-world read annotation for the meta-tools. */
const META_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

// The text block mirrors structuredContent for hosts that only read text.
// Compact JSON: indentation is pure overhead the agent pays twice per call.
function textResult(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    structuredContent: payload as Record<string, unknown>,
  };
}

/**
 * Register the three progressive-disclosure meta-tools against the ORIGINAL
 * (un-intercepted) registerTool so they don't get collapsed/catalogued.
 */
function registerMetaTools(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  originalRegisterTool: (name: string, config: any, handler: any) => unknown,
  handle: ToolExposureHandle,
  visibleGroupIds: [ToolGroupId, ...ToolGroupId[]],
  groupMetadata: Readonly<Record<ToolGroupId, GroupMeta>>,
  capabilityTruth?: {
    metaKey: string;
    localDiscovery: (name: string) => object;
  },
  securitySchemes?: ReadonlyArray<{
    type: "oauth2";
    scopes: readonly string[];
  }>,
  describeToolExample = "create_invoice",
  demoMode = false,
  generalProfile = false,
): void {
  const { catalog, groups } = handle;
  const demoStamp = demoMode ? READ_STAMP : {};
  // The meta-tools describe themselves (not counted in `catalog`/totalTools).
  const metaCatalog = new Map<string, CatalogEntry>();
  const registerMeta = (name: string, config: { title: string; description: string; inputSchema: unknown; [key: string]: unknown }, handler: unknown) => {
    metaCatalog.set(name, {
      name,
      group: "discovery",
      title: config.title,
      summary: firstSentence(config.description),
      description: config.description,
      readOnly: true,
      ...(capabilityTruth
        ? { annotations: META_ANNOTATIONS as Record<string, boolean>, capability: capabilityTruth.localDiscovery(name) as Record<string, unknown> }
        : {}),
      inputFields: inputSchemaFieldNames(config.inputSchema),
      unavailable: false,
    });
    return originalRegisterTool(name, config, handler);
  };
  // Rebuilt only when the catalog grew (tools register after the meta-tools).
  let indexed: IndexedTool<CatalogEntry>[] = [];
  const index = () => {
    if (indexed.length !== catalog.size) indexed = [...catalog.values()].map(indexTool);
    return indexed;
  };
  const oauthConfig = securitySchemes
    ? {
        securitySchemes: securitySchemes.map((scheme) => ({
          type: scheme.type,
          scopes: [...scheme.scopes],
        })),
      }
    : {};
  const metaConfig = (name: string) => {
    const metadata: Record<string, unknown> = {};
    if (securitySchemes) {
      metadata.securitySchemes = securitySchemes.map((scheme) => ({
        type: scheme.type,
        scopes: [...scheme.scopes],
      }));
    }
    if (capabilityTruth) {
      metadata[capabilityTruth.metaKey] = capabilityTruth.localDiscovery(name);
    }
    return Object.keys(metadata).length > 0 ? { _meta: metadata } : {};
  };

  const searchToolsInputShape = {
    query: z
      .string()
      .optional()
      .describe(
        "Free-text query — matches tool name, title, summary and group. " +
          "Omit to browse a whole group. / Texto libre; omitir para listar un grupo entero.",
      ),
    group: z
      .enum(visibleGroupIds)
      .optional()
      .describe("Restrict results to one tool domain / Filtrar por dominio."),
    limit: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Max results (default 25) / Máximo de resultados (por defecto 25)."),
  };
  const describeToolInputShape = {
    name: z
      .string()
      .describe(
        `Exact tool name as returned by search_tools (e.g. '${describeToolExample}') / ` +
          "Nombre exacto de la herramienta devuelto por search_tools.",
      ),
  };

  const listGroupsOutput = securitySchemes
    ? z.object({
        groups: z.array(z.object({
          group: z.enum(visibleGroupIds),
          label: z.string(),
          blurb: z.string(),
          toolCount: z.number().int().nonnegative(),
          unavailable: z.number().int().positive().optional(),
        })),
        totalGroups: z.number().int().nonnegative(),
        totalTools: z.number().int().nonnegative(),
        totalUnavailable: z.number().int().positive().optional(),
        next: z.string(),
      })
    : z.object({}).passthrough();
  const searchToolsOutput = securitySchemes
    ? z.object({
        query: z.string().nullable(),
        group: z.enum(visibleGroupIds).nullable(),
        count: z.number().int().nonnegative(),
        tools: z.array(z.object({
          name: z.string(),
          group: z.enum(visibleGroupIds),
          title: z.string(),
          summary: z.string(),
          readOnly: z.boolean(),
          inputFields: z.array(z.string()),
          score: z.number().int().nonnegative(),
        })),
        next: z.string(),
      })
    : z.object({}).passthrough();
  const describeToolOutput = securitySchemes
    ? z.object({
        name: z.string(),
        group: z.union([z.enum(visibleGroupIds), z.literal("discovery")]),
        title: z.string(),
        readOnly: z.boolean(),
        inputFields: z.array(z.string()),
        description: z.string(),
      })
    : z.object({}).passthrough();

  // -- list_tool_groups --
  registerMeta(
    "list_tool_groups",
    {
      title: "List tool groups",
      ...oauthConfig,
      ...metaConfig("list_tool_groups"),
      description:
        `List the available Frihet tool domains (${visibleGroupIds.join(", ")}) with a one-line blurb and tool ` +
        "count for each. Start here, then use search_tools(query) to find tools and describe_tool(name) " +
        "for a tool's full description and input fields. Only domains present in this reviewed connector are listed. " +
        "[openWorldHint: false — reads the in-process tool catalog only.] " +
        "/ Lista los dominios de herramientas de Frihet ERP con descripción y recuento. Empieza aquí.",
      annotations: META_ANNOTATIONS,
      inputSchema: securitySchemes ? z.object({}).strict() : {},
      outputSchema: listGroupsOutput.describe(
          "Tool domains with per-group blurb and tool count / Dominios de herramientas con descripción y recuento",
        ),
    },
    async () => {
      // toolCount counts every registered tool; `unavailable` (present only
      // when > 0) says how many of them search_tools hides as not deployed.
      const hiddenIn = (id: ToolGroupId) =>
        (groups.get(id) ?? []).filter((n) => catalog.get(n)?.unavailable).length;
      const out = visibleGroupIds
        .map((id) => ({
          group: id,
          label: groupMetadata[id].label,
          blurb: groupMetadata[id].blurb,
          toolCount: groups.get(id)?.length ?? 0,
          ...(hiddenIn(id) > 0 ? { unavailable: hiddenIn(id) } : {}),
        }))
        .filter((g) => g.toolCount > 0);
      const totalUnavailable = out.reduce((n, g) => n + (g.unavailable ?? 0), 0);
      return textResult({
        ...demoStamp,
        groups: out,
        totalGroups: out.length,
        totalTools: catalog.size,
        ...(totalUnavailable > 0 ? { totalUnavailable } : {}),
        next: "search_tools(query) to find tools; describe_tool(name) for full description and input fields.",
      });
    },
  );

  // -- search_tools --
  registerMeta(
    "search_tools",
    {
      title: "Search tools",
      ...oauthConfig,
      ...metaConfig("search_tools"),
      description:
        "Find Frihet ERP tools by free-text query (matches tool name, title, summary and group). " +
        (generalProfile ? "Queries work best in English or Spanish. " : "") +
        "Returns matching tools with their group, one-line summary, read-only flag and input field names — " +
        "progressive disclosure so you load only what you need. Optionally filter by group. " +
        "Then call describe_tool(name) for a tool's full description and call it by its real name. " +
        "[openWorldHint: false — reads the in-process tool catalog only.] " +
        "/ Busca herramientas por texto libre. Devuelve coincidencias con grupo, resumen y campos.",
      annotations: META_ANNOTATIONS,
      inputSchema: securitySchemes
        ? z.object(searchToolsInputShape).strict()
        : searchToolsInputShape,
      outputSchema: searchToolsOutput.describe(
          "Matching tools with group, summary, read-only flag and input fields / Herramientas coincidentes con grupo, resumen y campos",
        ),
    },
    // The SDK passes parsed args; we read defensively to stay schema-light.
    async (args: { query?: unknown; group?: unknown; limit?: unknown } = {}) => {
      const rawQuery = typeof args.query === "string" ? args.query.trim() : "";
      const groupFilter =
        typeof args.group === "string" ? (args.group as ToolGroupId) : undefined;
      const explicitLimit = typeof args.limit === "number" && args.limit > 0;
      const limit = explicitLimit ? Math.floor(args.limit as number) : 25;
      const parsed = parseQuery(rawQuery);
      const entries = index();
      const run = (q: string, group?: ToolGroupId) => searchIndex(entries, parseQuery(q), group);

      // Nothing to match, no domain, no explicit limit: orient instead of
      // dumping the first 25 alphabetical tools.
      if (parsed.terms.length === 0 && parsed.ids.length === 0 && !parsed.diagnostic && !groupFilter && !explicitLimit) {
        const available = new Map<string, number>();
        for (const { item } of run("").hits) {
          available.set(item.tool.group, (available.get(item.tool.group) ?? 0) + 1);
        }
        return textResult({
          ...demoStamp,
          query: null,
          group: null,
          count: 0,
          tools: [],
          orientation: {
            groups: visibleGroupIds
              .filter((id) => (available.get(id) ?? 0) > 0)
              .map((id) => ({ group: id, available: available.get(id) ?? 0 })),
            examples: ORIENTATION_EXAMPLES.filter((q) => run(q).hits.length > 0),
          },
          next: "Pass search_tools(query) with an intent or exact tool name, or search_tools(group) to browse one domain; list_tool_groups describes the domains.",
        });
      }

      const outcome = searchIndex(entries, parsed, groupFilter, generalProfile ? "general" : "lower");
      const page = outcome.hits.slice(0, limit).map(({ item, score }) => {
        const e = item.tool;
        return {
          name: e.name,
          group: e.group,
          title: e.title,
          summary: e.summary,
          readOnly: e.readOnly,
          ...(e.annotations ? { annotations: e.annotations } : {}),
          ...(e.capability ? { capability: e.capability } : {}),
          inputFields: e.inputFields,
          score: Math.round(score),
          // Only present in diagnostic results; normal hits never grow.
          ...(e.unavailable ? { available: false } : {}),
        };
      });

      const hidden = outcome.hiddenUnavailable > 0
        ? ` ${outcome.hiddenUnavailable} registered tool(s) match but are not deployed; add include:unavailable to the query to list them.`
        : "";
      const fiscalHint = visibleGroupIds.includes("fiscal" as ToolGroupId)
        ? " search_tools(group='fiscal') lists the fiscal tools you can call."
        : "";
      const withheld = outcome.withheldMutating > 0
        ? ` ${outcome.withheldMutating} tool(s) that change data also match but are listed only when the query asks for that action (e.g. "create ...", "delete ...") or names the tool.`
        : "";
      const REGIME_NOTES: Record<string, string> = {
        canary: "In the Canary Islands indirect tax is IGIC (AIEM on imports), not VAT: no tool serves it and the VAT models (303, 390, 349) do not apply.",
        ceuta: "In Ceuta and Melilla indirect tax is IPSI, not VAT: no tool serves it and the VAT models do not apply.",
        sii: "SII submission has no deployed tool.",
        corporate: "Corporate income tax (impuesto de sociedades) has no deployed tool.",
        other: "No deployed tool covers this tax.",
      };
      const regimeNote = parsed.regimeKeys.length > 0 && touchesFiscal(parsed)
        ? ` No deployed tool covers ${[...new Set(parsed.regimes)].map((r) => r.toUpperCase()).join(", ")}. ${parsed.regimeKeys.map((k) => REGIME_NOTES[k]).join(" ")}`
        : "";
      const unmet = outcome.unmetAction.length > 0
        ? ` No available tool in this profile performs that action on the object you named; the closest mutating tools (${outcome.unmetAction.join(", ")}) act on something else, so none is offered first.`
        : "";
      const idsCut = parsed.idsCutAt !== undefined
        ? ` Query longer than ${parsed.idsCutAt} characters: model numbers after character ${parsed.idsCutAt} were not read.`
        : "";
      const rephrase = " Queries work best in English or Spanish: rephrase in either, or use list_tool_groups to browse by domain.";
      let next = "describe_tool(name) for full description and input fields, then call the tool by its real name.";
      let suggestions: string[] = [];
      if (outcome.unserved.length > 0) {
        // A bare number may be an amount or a count: say so, instead of asserting it was a model.
        const bare = outcome.unserved.filter((id) => !parsed.markedIds.includes(id));
        const models = `Modelo ${outcome.unserved.join(", ")}`;
        const caveat = bare.length > 0 ? ` (${bare.join(", ")} was read as a possible model number; ignore this if it was an amount or a quantity)` : "";
        next = page.length === 0
          ? `No available tool serves ${models}${caveat}; no other model is substituted, and it cannot be prepared or read through this server.${regimeNote}${fiscalHint}${hidden}${withheld}${unmet}`
          : `${next} No available tool serves ${models}${caveat}; it is not substituted.${regimeNote}${hidden}${withheld}${unmet}`;
      } else if (page.length === 0) {
        // Only callable tools: a suggestion must not reintroduce a hidden one.
        suggestions = suggestNames(
          rawQuery,
          [...catalog.values()].filter((e) => !e.unavailable).map((e) => e.name),
        );
        const shown = rawQuery.length > 60 ? `${rawQuery.slice(0, 57)}...` : rawQuery;
        // Only tool names/descriptions are searched. A tax regime can still be
        // accepted as an input of a tool that never says its name (IGIC rate or
        // location on invoice/quote tools), so a miss must not read as "unsupported".
        next =
          (outcome.withheldMutating > 0
            ? `No read-only tool matches '${shown}'.`
            : `No available tool matches '${shown}' by name or description.`) +
          (touchesFiscal(parsed) ? " Field-level support (e.g. a tax rate or location input on invoice/quote tools) is not searched: check describe_tool(name)." : "") +
          (suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "") +
          hidden +
          regimeNote +
          (touchesFiscal(parsed) ? fiscalHint : "") +
          withheld +
          unmet +
          rephrase;
      } else {
        next += regimeNote + hidden + withheld + unmet;
      }

      if (parsed.idsDropped > 0) {
        next += ` Only the first ${parsed.ids.length} model numbers were considered (${parsed.idsDropped} ignored).`;
      }

      next += idsCut;
      if (parsed.truncated) {
        next += " Query longer than 256 characters: text matching used only its first part; model numbers were read from the whole query.";
      }

      return textResult({
        ...demoStamp,
        query: rawQuery.toLowerCase() || null,
        group: groupFilter ?? null,
        count: page.length,
        tools: page,
        ...(outcome.unserved.length > 0 ? { unserved: outcome.unserved } : {}),
        ...(suggestions.length > 0 ? { suggestions } : {}),
        next,
      });
    },
  );

  // -- describe_tool --
  registerMeta(
    "describe_tool",
    {
      title: "Describe tool",
      ...oauthConfig,
      ...metaConfig("describe_tool"),
      description:
        "Return the full original description, group, read-only flag and input field names for a specific " +
        "Frihet ERP tool by its exact name (as returned by search_tools). Use this to load a tool's full " +
        "depth on demand before calling it. " +
        "[openWorldHint: false — reads the in-process tool catalog only.] " +
        "/ Devuelve la descripción completa de una herramienta por su nombre exacto.",
      annotations: META_ANNOTATIONS,
      inputSchema: securitySchemes
        ? z.object(describeToolInputShape).strict()
        : describeToolInputShape,
      outputSchema: describeToolOutput.describe(
          "A tool's full description, group, read-only flag and input field names / Descripción completa de una herramienta",
        ),
    },
    async (args: { name?: unknown } = {}) => {
      const name = typeof args.name === "string" ? args.name.trim() : "";
      // tools/list also shows the fiscal aliases; one describes its canonical tool, when this surface has it.
      const entry = catalog.get(name) ?? metaCatalog.get(name) ?? catalog.get(FISCAL_MODELO_ALIASES[name] ?? "");
      if (!entry) {
        // Suggest near matches (substring first, then small edit distance).
        // Unlike search, describe_tool may name not-deployed tools: it answers
        // them by exact name with their NOT DEPLOYED description (pinned).
        const suggestions = suggestNames(name, [...catalog.keys(), ...metaCatalog.keys()]);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  ...demoStamp,
                  error: name
                    ? `No tool named '${name}'.`
                    : "Provide { name } — the exact tool name from search_tools.",
                  suggestions,
                  next: "Call search_tools(query) to find the right name.",
                },
              ),
            },
          ],
          isError: true,
        };
      }
      return textResult({
        ...demoStamp,
        name: entry.name,
        group: entry.group,
        title: entry.title,
        readOnly: entry.readOnly,
        ...(entry.annotations ? { annotations: entry.annotations } : {}),
        ...(entry.capability ? { capability: entry.capability } : {}),
        inputFields: entry.inputFields,
        description: entry.description,
      });
    },
  );
}

/** Number of meta-tools added in grouped mode (for logging). */
export const GROUPED_META_TOOL_COUNT = META_TOOL_NAMES.size;

/** Exposed for logging/tests. */
export const TOOL_GROUP_IDS = Object.keys(GROUPS) as ToolGroupId[];
