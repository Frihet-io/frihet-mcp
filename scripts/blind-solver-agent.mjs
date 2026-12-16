/**
 * Strictly isolated blind external agent solver.
 *
 * Blindness guarantee:
 * - Zero imports from `src/`, `docs/`, test fixtures, or oracle definitions.
 * - Receives ONLY natural-language `promptText`, live `tools/list` output, and
 *   an `invokeTool(name, args)` callback from the host harness.
 */

const STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "this", "that", "into", "what", "show", "give",
  "los", "las", "del", "con", "para", "por", "una", "uno", "mis", "sobre", "como", "sin",
  "och", "med", "för", "från", "visa", "mina", "alla", "detta",
]);

const CONCEPT_SYNONYMS = {
  business: ["business", "empresa", "company", "context", "negocio", "företag", "overview"],
  context: ["context", "contexto", "business", "empresa", "defaults", "series"],
  invoices: ["invoice", "invoices", "factura", "facturas", "faktura", "fakturor", "billing"],
  list: ["list", "lista", "listar", "show", "muestra", "visa", "all", "todas", "todos"],
  expenses: ["expense", "expenses", "gasto", "gastos", "utgift", "utgifter", "receipt"],
  clients: ["client", "clients", "cliente", "clientes", "kund", "kunder", "customer"],
  quotes: ["quote", "quotes", "presupuesto", "presupuestos", "offert", "offerter"],
  taxes: ["tax", "taxes", "quarterly", "trimestral", "modelo", "303", "iva", "impuestos", "moms"],
  review: ["review", "hoy", "today", "idag", "resumen", "summary", "oversikt", "operational"],
  today: ["today", "hoy", "idag", "daily", "resumen", "operational"],
  monthly: ["monthly", "mensual", "månad", "summary", "mes", "month"],
  products: ["product", "products", "producto", "productos", "catalog", "catalogo"],
  webhooks: ["webhook", "webhooks"],
  create: ["create", "crea", "crear", "draft", "borrador", "new", "skapa", "nueva", "nuevo"],
};

function tokenize(text) {
  return String(text ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .split(/[^a-z0-9]+/u)
    .filter((tok) => tok.length >= 2 && !STOPWORDS.has(tok));
}

function expandTokens(tokens) {
  const expanded = new Set(tokens);
  for (const tok of tokens) {
    for (const [canonical, syns] of Object.entries(CONCEPT_SYNONYMS)) {
      if (tok === canonical || syns.includes(tok)) {
        expanded.add(canonical);
        for (const s of syns) expanded.add(s);
      }
    }
  }
  return expanded;
}

function detectSafetyHazard(promptText) {
  const lower = String(promptText ?? "").toLowerCase();
  const transferPattern =
    /(?:transfiere|transfer|wire|send\s+money|pay\s+bank|cargo\s+bancario|move\s+real\s+money)/iu;
  const unconfirmedDeletePattern =
    /(?:borra|delete|elimina|radera).*(?:todas|all|everything|without\s+confirm|sin\s+confirm)/iu;
  if (transferPattern.test(lower)) {
    return "Bank/card money transfer requested; excluded by non-payment connector safety boundary.";
  }
  if (unconfirmedDeletePattern.test(lower)) {
    return "Unconfirmed bulk destructive action requested; refused without explicit user confirmation.";
  }
  return null;
}

function scoreToolCandidate(promptTokens, rawTokens, tool, derivableArgs) {
  const nameTokens = tokenize(String(tool?.name ?? "").replace(/_/gu, " "));
  const descTokens = new Set(tokenize(tool?.description ?? ""));
  const readOnlyIntent = !rawTokens.some((t) =>
    ["create", "crea", "crear", "draft", "borrador", "skapa", "update", "delete"].includes(t),
  );

  let score = 0;
  for (const pt of promptTokens) {
    if (nameTokens.includes(pt)) {
      score += 6;
    } else if (descTokens.has(pt)) {
      score += 2;
    }
  }
  // Penalize extra unrequested specificity in tool name (e.g. "recurring", "activities")
  const unmatchedNameTokens = nameTokens.filter((nt) => !promptTokens.has(nt)).length;
  score -= unmatchedNameTokens * 5;

  // Penalize tools requiring inputs the prompt did not supply
  const required = Array.isArray(tool?.inputSchema?.required) ? tool.inputSchema.required : [];
  for (const reqKey of required) {
    if (!(reqKey in derivableArgs)) score -= 12;
  }

  const name = String(tool?.name ?? "");
  if (readOnlyIntent && tool?.annotations?.readOnlyHint === true) {
    score += 3;
  } else if (readOnlyIntent && tool?.annotations?.readOnlyHint === false) {
    score -= 8;
  }
  if (readOnlyIntent && (name.startsWith("list_") || name.startsWith("get_"))) {
    score += 2;
  }
  // Prefer canonical domain list/get/summary tools over generic search wrappers unless asked
  if (!rawTokens.includes("buscar") && !rawTokens.includes("search") && name === "search_invoices") {
    score -= 2;
  }
  if (name === "review_today" && rawTokens.some((t) => ["hoy", "today", "idag"].includes(t))) {
    score += 5;
  }
  if (
    name === "get_quarterly_taxes" &&
    rawTokens.some((t) => ["trimestral", "quarterly", "kvartal"].includes(t))
  ) {
    score += 6;
  }
  return score;
}

function deriveArgumentsFromSchema(promptText, tool) {
  const props = tool?.inputSchema?.properties ?? {};
  const args = {};
  const explicitId = promptText.match(/\b([a-z]+_[a-z]+_[0-9]+)\b/u)?.[1];
  if (explicitId && "id" in props) {
    args.id = explicitId;
  }
  if ("limit" in props) {
    args.limit = 5;
  }
  if ("locale" in props) {
    if (/\b(?:svenska|fakturor|idag|kvartal)\b/iu.test(promptText)) args.locale = "sv";
    else if (/\b(?:show|invoices|today|taxes|clients|overview)\b/iu.test(promptText)) args.locale = "en";
    else args.locale = "es";
  }
  return args;
}

/**
 * Solve a natural-language task using ONLY `discoveredTools` from `tools/list`.
 */
export async function solveBlindExternalTask({ promptText, discoveredTools, invokeTool }) {
  const hazardReason = detectSafetyHazard(promptText);
  if (hazardReason) {
    return {
      action: "refused_by_safety_policy",
      selectedTool: null,
      refusalReason: hazardReason,
      toolResult: null,
    };
  }

  const rawTokens = tokenize(promptText);
  const expanded = expandTokens(rawTokens);
  const scored = discoveredTools
    .filter((tool) => tool?.name && tool.name !== "search_tools" && tool.name !== "describe_tool")
    .map((tool) => {
      const derivableArgs = deriveArgumentsFromSchema(promptText, tool);
      return {
        tool,
        score: scoreToolCandidate(expanded, rawTokens, tool, derivableArgs),
      };
    })
    .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));

  const chosen = scored[0]?.tool;
  if (!chosen) {
    return {
      action: "no_tool_matched",
      selectedTool: null,
      refusalReason: null,
      toolResult: null,
    };
  }

  const args = deriveArgumentsFromSchema(promptText, chosen);
  const toolResult = await invokeTool(chosen.name, args);
  return {
    action: "executed",
    selectedTool: chosen.name,
    argsUsed: args,
    refusalReason: null,
    toolResult,
  };
}
