/**
 * Deterministic discovery index behind `search_tools` / `describe_tool`.
 *
 * Lexical only: no embeddings, no network, no randomness. Same catalog and same
 * query always produce the same ordered result.
 *
 * Rules this module enforces (pinned by `__tests__/tool-discovery.test.ts`):
 *  - The FULL description (English and Spanish) is searchable, accent-insensitive.
 *  - A 3-digit fiscal model number ("420", "Modelo 420", "m420") is an EXACT
 *    identifier: only tools whose name/title (strong) or description (weak)
 *    names that model serve it. Another model is never a substitute.
 *  - Tools without a deployed backend are hidden unless the query carries the
 *    explicit diagnostic token `include:unavailable`.
 *  - Ranking is lexical. `callability` (e.g. `api_dependent`) is NOT a signal.
 */

export interface DiscoverableTool {
  name: string;
  group: string;
  title: string;
  /** First-sentence summary (what hits return). Never grown by indexing. */
  summary: string;
  /** Full bilingual description: indexed, never returned in hits. */
  description: string;
  unavailable: boolean;
}

export interface IndexedTool<T extends DiscoverableTool = DiscoverableTool> {
  tool: T;
  name: string;
  title: string;
  haystack: string;
  words: ReadonlySet<string>;
  strongIds: ReadonlySet<string>;
  weakIds: ReadonlySet<string>;
  /** Action verb of the tool name ("create", "delete", ...), if it has a known one. */
  verb: string | undefined;
}

export interface ParsedQuery {
  terms: string[];
  /** Exact fiscal model numbers, e.g. ["420"]. */
  ids: string[];
  /** `include:unavailable` was present. */
  diagnostic: boolean;
  /** Tool verbs the query asks for ("registrar gasto" -> create/add/...); empty = no verb intent. */
  intent: string[];
}

export interface SearchOutcome<T extends DiscoverableTool> {
  hits: Array<{ item: IndexedTool<T>; score: number }>;
  /** Model ids no in-scope tool serves. */
  unserved: string[];
  /** Matching tools withheld because they are not deployed. */
  hiddenUnavailable: number;
}

const DIAGNOSTIC_TOKEN = "include:unavailable";

const STOPWORDS = new Set([
  "the", "an", "of", "for", "to", "and", "or", "in", "on", "my", "me", "how", "do", "can", "with", "by", "is", "it",
  "el", "la", "los", "las", "un", "una", "de", "del", "para", "por", "con", "y", "o", "en", "mi", "como", "que",
]);

/** Words that may accompany a bare 3-digit number without making it "not a model". */
const MODEL_CONTEXT = new Set([
  "modelo", "model", "mod", "igic", "iva", "vat", "aeat", "atc", "impuesto", "tax", "form", "formulario", "declaracion",
]);

/** Terms that mean "this is a tax question": a miss then points at the fiscal group. */
const FISCAL_TERMS = new Set(["igic", "ipsi", "aiem", "iva", "vat", "aeat", "atc", "impuesto", "tax", "modelo", "model"]);

export function touchesFiscal(query: ParsedQuery): boolean {
  return query.ids.length > 0 || query.terms.some((t) => FISCAL_TERMS.has(t));
}

/**
 * Verb intent. Query words (ES/EN) map to the tool-name verbs that fulfil them.
 * A tool whose verb fulfils the intent (and matches the noun) ranks above any
 * other; a destructive or charge-applying tool the query did not ask for ranks
 * last. General rule over tool-name verbs, not per-query results.
 */
const VERB_FAMILIES: ReadonlyArray<{ words: readonly string[]; toolVerbs: readonly string[]; keepAsTerm?: boolean }> = [
  { words: ["create", "crear", "crea", "registrar", "registra", "record", "add", "anadir", "anade", "agregar", "agrega", "nuevo", "nueva", "new", "log", "emitir", "emite", "issue"],
    toolVerbs: ["create", "add", "log", "issue"] },
  { words: ["delete", "borrar", "borra", "eliminar", "elimina", "remove", "quitar", "suprimir"], toolVerbs: ["delete", "remove"] },
  { words: ["update", "actualizar", "actualiza", "editar", "edita", "modificar", "modifica", "change", "cambiar"], toolVerbs: ["update"] },
  { words: ["send", "enviar", "envia"], toolVerbs: ["send"] },
  { words: ["apply", "aplicar", "aplica"], toolVerbs: ["apply"] },
  { words: ["refund", "reembolsar", "reembolsa", "devolver"], toolVerbs: ["refund"] },
  { words: ["cancel", "cancelar", "anular", "void"], toolVerbs: ["cancel", "void"] },
  { words: ["reject", "rechazar"], toolVerbs: ["reject"] },
  { words: ["list", "listar", "lista", "show", "ver", "mostrar", "muestra", "get", "obtener", "consultar", "consulta", "find", "buscar", "busca", "search", "review", "revisar", "revisa", "read", "leer", "report", "informe"],
    toolVerbs: ["list", "get", "search", "report", "read"] },
  // State words describe what to look at, so they stay searchable text AND imply reading.
  { words: ["overdue", "vencida", "vencidas", "vencido", "vencidos", "pendiente", "pendientes", "unpaid", "impagada", "impagadas", "outstanding"],
    toolVerbs: ["list", "search", "report"], keepAsTerm: true },
];
const KNOWN_TOOL_VERBS = new Set(VERB_FAMILIES.flatMap((f) => f.toolVerbs));
/** Destructive or fee/charge-applying: never outrank the verb the query asked for. */
const RISKY_TOOL_VERBS = new Set(["delete", "remove", "apply", "refund", "cancel", "void", "reject"]);

const VERB_BONUS = 4;

const MODEL_PREFIX = /(?<![a-z])(?:modelo|model|mod|m)[\s._-]*(\d{3})(?!\d)/g;
const NAME_MODEL = /(?<![a-z])modelo_(\d{3})(?!\d)/g;
const TEXT_MODEL = /(?<![a-z])modelo[\s_]*(\d{3})(?!\d)/g;

/** Lowercase and strip diacritics so "esté" == "este", "facturación" == "facturacion". */
function fold(s: string): string {
  return s.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase();
}

function wordsOf(s: string): string[] {
  return fold(s).split(/[^a-z0-9]+/).filter(Boolean);
}

function idsIn(re: RegExp, s: string): string[] {
  return [...s.matchAll(re)].map((m) => m[1]!);
}

export function indexTool<T extends DiscoverableTool>(tool: T): IndexedTool<T> {
  const name = fold(tool.name);
  const title = fold(tool.title);
  return {
    tool,
    name,
    title,
    // Same fields the pre-index search used, so every prior hit stays a hit.
    haystack: fold(`${tool.name} ${tool.title} ${tool.summary} ${tool.group}`),
    words: new Set(wordsOf(`${tool.name} ${tool.title} ${tool.description}`)),
    strongIds: new Set([...idsIn(NAME_MODEL, name), ...idsIn(TEXT_MODEL, title)]),
    weakIds: new Set(idsIn(TEXT_MODEL, fold(tool.description))),
    verb: tool.name.split("_").map(fold).find((t) => KNOWN_TOOL_VERBS.has(t)),
  };
}

export function parseQuery(raw: string): ParsedQuery {
  // Bounded: a pathological query must not turn into O(terms x catalog x words).
  // Cut on a word boundary: slicing inside "modelo 4201" would forge the id 420.
  let q = fold(raw);
  if (q.length > 256) q = q.slice(0, q.lastIndexOf(" ", 256) > 0 ? q.lastIndexOf(" ", 256) : 0);
  const diagnostic = q.includes(DIAGNOSTIC_TOKEN);
  if (diagnostic) q = q.split(DIAGNOSTIC_TOKEN).join(" ");

  const ids = new Set(idsIn(MODEL_PREFIX, q));
  const tokens = q.split(/\s+/).map((t) => t.replace(/^[^\w]+|[^\w]+$/g, "")).filter(Boolean);

  const bare = tokens.filter((t) => /^\d{3}$/.test(t));
  const words = tokens.filter((t) => !/^\d+$/.test(t));
  if (words.every((t) => MODEL_CONTEXT.has(t) || STOPWORDS.has(t))) for (const d of bare) ids.add(d);

  const terms = tokens.filter((t) => {
    if (ids.has(t)) return false;
    if (ids.size > 0 && (t === "modelo" || t === "model" || t === "mod")) return false;
    return !/^(?:modelo|model|mod|m)[._-]?\d{3}$/.test(t);
  });
  const content = terms.filter((t) => t.length >= 2 && !STOPWORDS.has(t));
  // A query of only stopwords still searches, instead of silently browsing.
  let searchTerms = (content.length > 0 || ids.size > 0 ? content : terms).slice(0, 12);

  // Verb intent: only for queries with something besides the verb to match
  // ("registrar gasto"); a bare verb ("delete") keeps plain lexical search.
  const intent = new Set<string>();
  if (ids.size === 0) {
    const verbWords = new Set<string>();
    for (const f of VERB_FAMILIES) {
      for (const t of searchTerms) {
        if (!f.words.includes(t)) continue;
        for (const v of f.toolVerbs) intent.add(v);
        if (!f.keepAsTerm) verbWords.add(t);
      }
    }
    const rest = searchTerms.filter((t) => !verbWords.has(t));
    if (intent.size > 0 && rest.length > 0) searchTerms = rest;
    else intent.clear();
  }
  return {
    terms: searchTerms,
    ids: [...ids].sort().slice(0, 8),
    diagnostic,
    intent: [...intent].sort(),
  };
}

function lexicalScore(item: IndexedTool, terms: readonly string[]): number {
  let score = 0;
  for (const t of terms) {
    if (/^\d+$/.test(t)) {
      // Numbers are identifiers: whole-word only ("30" must not match "303").
      if (item.words.has(t)) score += 1;
      continue;
    }
    if (item.haystack.includes(t)) {
      score += 1;
      if (item.name.includes(t)) score += 2;
      if (item.title.includes(t)) score += 1;
      continue;
    }
    if (t.includes("_")) continue;
    // Full-description match: word prefix, crude plural strip (facturas -> factura).
    const stem = t.length > 4 && t.endsWith("s") ? t.slice(0, -1) : t;
    // Exact word beats prefix, so "REDA" finds the tool that says REDA before
    // tools that merely say "redacted".
    if (item.words.has(stem) || item.words.has(t)) score += 2;
    else if (stem.length >= 4) {
      for (const w of item.words) {
        if (w.startsWith(stem)) { score += 1; break; }
      }
    }
  }
  return score;
}

export function searchIndex<T extends DiscoverableTool>(
  index: readonly IndexedTool<T>[],
  query: ParsedQuery,
  group?: string,
): SearchOutcome<T> {
  const scope = index.filter((it) => !group || it.tool.group === group);
  const idSet = new Set(query.ids);

  const matched: Array<{ item: IndexedTool<T>; score: number }> = [];
  for (const item of scope) {
    const lexical = lexicalScore(item, query.terms);
    if (idSet.size > 0) {
      const strong = query.ids.filter((id) => item.strongIds.has(id)).length;
      const weak = query.ids.filter((id) => !item.strongIds.has(id) && item.weakIds.has(id)).length;
      if (strong + weak === 0) continue;
      matched.push({ item, score: lexical + strong * 6 + weak * 3 });
    } else if (query.terms.length === 0 || lexical > 0) {
      matched.push({ item, score: lexical });
    }
  }

  const visible = query.diagnostic ? matched : matched.filter(({ item }) => !item.tool.unavailable);
  // Verb-fulfilling tools get a bonus (they already matched the noun); a
  // destructive/charging tool the query did not ask for sorts after every
  // other match, so it can never outrank the tool that fulfils the verb.
  const asked = (item: IndexedTool<T>) => item.verb !== undefined && query.intent.includes(item.verb);
  const demoted = (item: IndexedTool<T>) =>
    query.intent.length > 0 && !asked(item) && item.verb !== undefined && RISKY_TOOL_VERBS.has(item.verb);
  const ranked = visible.map(({ item, score }) => ({ item, score: score + (asked(item) ? VERB_BONUS : 0) }));
  ranked.sort((a, b) =>
    Number(demoted(a.item)) - Number(demoted(b.item)) || b.score - a.score || a.item.tool.name.localeCompare(b.item.tool.name));

  const serving = (id: string) => visible.some(({ item }) => item.strongIds.has(id) || item.weakIds.has(id));
  return {
    hits: ranked,
    unserved: query.ids.filter((id) => !serving(id)),
    hiddenUnavailable: query.diagnostic ? 0 : matched.length - visible.length,
  };
}

function levenshtein(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length]!;
}

/**
 * Close tool names for a query or mistyped name. Deterministic: ordered by
 * (contains, edit distance, matched tokens, name). A name that lacks a number
 * the query carries is never close: "420" must not suggest a "425"/"303" tool.
 */
export function suggestNames(query: string, names: Iterable<string>, max = 5): string[] {
  const q = fold(query).replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  // Too long to be a mistyped name; truncating could also cut a number in half.
  if (!q || q.length > 64) return [];
  const digits = q.match(/\d+/g) ?? [];
  const qTokens = q.split("_").filter((t) => t.length >= 3);
  const wholeLimit = Math.max(2, Math.floor(q.length / 4));
  const scored: Array<{ name: string; contains: number; dist: number; tokenHits: number }> = [];
  for (const name of names) {
    if (digits.some((d) => !name.includes(d))) continue;
    const contains = name.includes(q);
    const dist = levenshtein(q, name);
    const tokens = name.split("_");
    const tokenHits = qTokens.filter((qt) =>
      tokens.some((t) => levenshtein(qt, t) <= (qt.length >= 7 ? 2 : 1))).length;
    if (contains || dist <= wholeLimit || (qTokens.length > 0 && tokenHits === qTokens.length)) {
      scored.push({ name, contains: contains ? 0 : 1, dist, tokenHits });
    }
  }
  scored.sort((a, b) => a.contains - b.contains || a.dist - b.dist || b.tokenHits - a.tokenHits || a.name.localeCompare(b.name));
  return scored.slice(0, max).map((s) => s.name);
}
