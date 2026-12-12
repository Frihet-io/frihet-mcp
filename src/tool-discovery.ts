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
  nameTokens: readonly string[];
  /** Destructive / charging / regulatory-submission tools: sorted after other matches unless asked for. */
  risk: { verb?: string; unlock?: RegExp } | undefined;
}

export interface ParsedQuery {
  terms: string[];
  /** Exact fiscal model numbers, e.g. ["420"]. */
  ids: string[];
  /** `include:unavailable` was present. */
  diagnostic: boolean;
  /** Tool verbs the query asks for ("registrar gasto" -> create/add/...); empty = no verb intent. */
  intent: string[];
  /** Tool-name tokens implied by the intent words ("pagar" -> paid, payment). */
  intentTokens: string[];
  /** Every tool verb any query word names, intent or not. Unlocks risky tools. */
  asked: string[];
  /** Folded alphanumeric words of the query. */
  words: string[];
  /** Model ids beyond the cap, not considered. */
  idsDropped: number;
}

export interface SearchOutcome<T extends DiscoverableTool> {
  hits: Array<{ item: IndexedTool<T>; score: number }>;
  /** Model ids no in-scope tool serves. */
  unserved: string[];
  /** Matching tools withheld because they are not deployed. */
  hiddenUnavailable: number;
}

const DIAGNOSTIC_TOKEN = /(?<![^\s])include:unavailable(?![^\s])/g;

const STOPWORDS = new Set([
  "the", "an", "of", "for", "to", "and", "or", "in", "on", "my", "me", "how", "do", "can", "with", "by", "is", "it",
  "el", "la", "los", "las", "un", "una", "de", "del", "para", "por", "con", "y", "o", "en", "mi", "como", "que",
]);

/** Words that may accompany a bare 3-digit number without making it "not a model". */
const MODEL_CONTEXT = new Set([
  "modelo", "model", "mod", "igic", "iva", "vat", "aeat", "atc", "impuesto", "tax", "form", "formulario", "declaracion",
  "prepare", "preparar", "presentar", "presenta", "declarar", "declare", "calcular", "calculate", "file", "filing", "liquidar",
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
interface VerbFamily {
  words: readonly string[];
  toolVerbs: readonly string[];
  /** Tool-name tokens that also fulfil the intent ("pagar" -> mark_invoice_paid). */
  nameTokens?: readonly string[];
  /** State words stay searchable text as well as implying an intent. */
  keepAsTerm?: boolean;
}
const VERB_FAMILIES: readonly VerbFamily[] = [
  { words: ["create", "crear", "crea", "registrar", "registra", "record", "add", "anadir", "anade", "agregar", "agrega", "nuevo", "nueva", "new", "log", "emitir", "emite", "issue"],
    toolVerbs: ["create", "add", "log", "issue"] },
  { words: ["delete", "borrar", "borra", "eliminar", "elimina", "remove", "quitar", "suprimir"], toolVerbs: ["delete", "remove"] },
  { words: ["update", "actualizar", "actualiza", "editar", "edita", "modificar", "modifica", "change", "cambiar"], toolVerbs: ["update"] },
  { words: ["send", "enviar", "envia"], toolVerbs: ["send"] },
  { words: ["apply", "aplicar", "aplica"], toolVerbs: ["apply"] },
  { words: ["refund", "reembolsar", "reembolsa", "devolver"], toolVerbs: ["refund"] },
  { words: ["cancel", "cancelar", "anular", "void"], toolVerbs: ["cancel", "void"] },
  { words: ["reject", "rechazar"], toolVerbs: ["reject"] },
  { words: ["submit", "resubmit", "presentar", "presenta", "reenviar", "reenvia"], toolVerbs: ["submit", "resubmit"] },
  { words: ["close", "cerrar", "cierra", "reopen", "reabrir", "reabre"], toolVerbs: ["close", "reopen"] },
  { words: ["run", "ejecutar", "ejecuta"], toolVerbs: ["run"] },
  { words: ["mark", "marcar", "marca"], toolVerbs: ["mark"] },
  { words: ["pay", "pagar", "paga", "cobrar", "cobra", "cobro", "charge", "collect", "abonar", "settle"],
    toolVerbs: ["mark"], nameTokens: ["paid", "payment"] },
  { words: ["list", "listar", "lista", "show", "ver", "mostrar", "muestra", "get", "obtener", "consultar", "consulta", "find", "buscar", "busca", "search", "review", "revisar", "revisa", "read", "leer", "report", "informe"],
    toolVerbs: ["list", "get", "search", "report", "read"] },
  // State words describe what to look at, so they stay searchable text AND imply reading.
  { words: ["overdue", "vencida", "vencidas", "vencido", "vencidos", "pendiente", "pendientes", "unpaid", "impagada", "impagadas", "outstanding"],
    toolVerbs: ["list", "search", "report"], keepAsTerm: true },
  { words: ["paid", "pagada", "pagadas", "pagado", "pagados"], toolVerbs: ["mark"], nameTokens: ["paid"], keepAsTerm: true },
];
const KNOWN_TOOL_VERBS = new Set(VERB_FAMILIES.flatMap((f) => f.toolVerbs));
const FAMILY_WORDS = new Set(VERB_FAMILIES.flatMap((f) => f.words));
/**
 * Destructive, charge-applying or regulatory-submission verbs. A tool whose
 * FIRST or LAST name token is one of these is sorted after every other match
 * unless the query names that verb. Unknown intent defaults to demoting.
 * (First/last only: "period_close_status" is a read, "period_close" is not.)
 */
const RISKY_TOOL_VERBS = new Set([
  "delete", "remove", "apply", "refund", "cancel", "void", "reject", "submit", "resubmit", "close", "reopen", "run",
]);
/** Tools risky for another reason: unlocked only by the topic word, never by "send". */
const RISKY_UNLOCK_WORDS: Readonly<Record<string, RegExp>> = {
  send_einvoice: /^(?:einvoice|einvoices|efactura|facturae|electronic\w*|electronica\w*|peppol|ubl|xml)$/,
};

const VERB_BONUS = 4;

/**
 * Any number-like token after modelo/model/mod/m (optionally "nº", "n", "num"):
 * an id ATTEMPT, valid or not ("420", "42O", "41", "4150", "0415"). Only an
 * exact 3-digit match serves; anything else is reported unserved.
 */
const MODEL_ATTEMPT =
  /(?<![a-z])((?:modelo|model|mod)[\s._-]*|m[._-]?)(?:(?:n\.?[º°o]\.?|num(?:ero)?\.?)[\s._-]*|n[\s._-]+)?([0-9o]*[0-9][0-9o]*)(?![a-z0-9])/g;

/** The bare "m" prefix (m420) only counts for a well-formed 3-digit id: "m2", "m365"-style names are not Modelo attempts. */
function modelAttempts(q: string): string[] {
  return [...q.matchAll(MODEL_ATTEMPT)]
    .filter((m) => !/^m[._-]?$/.test(m[1]!) || /^\d{3}$/.test(m[2]!))
    .map((m) => m[2]!);
}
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

function riskOf(name: string, tokens: readonly string[]): IndexedTool["risk"] {
  const edge = [tokens[0], tokens[tokens.length - 1]].find((t) => t !== undefined && RISKY_TOOL_VERBS.has(t));
  if (edge) return { verb: edge };
  const unlock = RISKY_UNLOCK_WORDS[name];
  return unlock ? { unlock } : undefined;
}

export function indexTool<T extends DiscoverableTool>(tool: T): IndexedTool<T> {
  const name = fold(tool.name);
  const nameTokens = name.split("_").filter(Boolean);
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
    verb: nameTokens.find((t) => KNOWN_TOOL_VERBS.has(t)),
    nameTokens,
    risk: riskOf(tool.name, nameTokens),
  };
}

export function parseQuery(raw: string): ParsedQuery {
  // Bounded: a pathological query must not turn into O(terms x catalog x words).
  // Cut on a word boundary: slicing inside "modelo 4201" would forge the id 420.
  let q = fold(raw);
  if (q.length > 256) q = q.slice(0, q.lastIndexOf(" ", 256) > 0 ? q.lastIndexOf(" ", 256) : 0);
  const diagnostic = DIAGNOSTIC_TOKEN.test(q);
  DIAGNOSTIC_TOKEN.lastIndex = 0;
  if (diagnostic) q = q.replace(DIAGNOSTIC_TOKEN, " ");

  const ids = new Set(modelAttempts(q));
  const tokens = q.split(/\s+/).map((t) => t.replace(/^[^\w]+|[^\w]+$/g, "")).filter(Boolean);
  const words = wordsOf(q);

  const bare = tokens.filter((t) => /^\d{3}$/.test(t));
  const rest = tokens.filter((t) => !/^\d+$/.test(t));
  if (rest.every((t) => MODEL_CONTEXT.has(t) || STOPWORDS.has(t) || FAMILY_WORDS.has(t))) for (const d of bare) ids.add(d);

  const terms = tokens.filter((t) => {
    if (ids.has(t)) return false;
    if (ids.size > 0 && (t === "modelo" || t === "model" || t === "mod" || t === "n" || t === "no" || t === "num" || t === "numero" || /^n[º°]$/.test(t))) return false;
    return !/^(?:modelo|model|mod|m)[._-]?[0-9o]*[0-9][0-9o]*$/.test(t);
  });
  const content = terms.filter((t) => t.length >= 2 && !STOPWORDS.has(t));
  // A query of only stopwords still searches, instead of silently browsing.
  let searchTerms = (content.length > 0 || ids.size > 0 ? content : terms).slice(0, 12);

  // Every verb any word names (also from "delete_invoice"): unlocks risky tools.
  const asked = new Set<string>();
  for (const f of VERB_FAMILIES) if (words.some((w) => f.words.includes(w))) for (const v of f.toolVerbs) asked.add(v);

  // Verb intent: only for queries with something besides the verb to match
  // ("registrar gasto"); a bare verb ("delete") keeps plain lexical search.
  const intent = new Set<string>();
  const intentTokens = new Set<string>();
  if (ids.size === 0) {
    const verbWords = new Set<string>();
    for (const f of VERB_FAMILIES) {
      for (const t of searchTerms) {
        if (!f.words.includes(t)) continue;
        for (const v of f.toolVerbs) intent.add(v);
        for (const n of f.nameTokens ?? []) intentTokens.add(n);
        if (!f.keepAsTerm) verbWords.add(t);
      }
    }
    const remaining = searchTerms.filter((t) => !verbWords.has(t));
    if (intent.size > 0 && remaining.length > 0) searchTerms = remaining;
    else { intent.clear(); intentTokens.clear(); }
  }
  const sortedIds = [...ids].sort();
  return {
    terms: searchTerms,
    ids: sortedIds.slice(0, 8),
    idsDropped: Math.max(0, sortedIds.length - 8),
    diagnostic,
    intent: [...intent].sort(),
    intentTokens: [...intentTokens].sort(),
    asked: [...asked].sort(),
    words,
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
  // Verb-fulfilling tools get a bonus (they already matched the noun). A risky
  // tool (destructive, charging, regulatory submission) sorts after every other
  // match unless the query names its verb or the tool itself: an unknown intent
  // demotes, it never defaults to "maybe they meant delete".
  const asked = (item: IndexedTool<T>) =>
    (item.verb !== undefined && query.intent.includes(item.verb)) ||
    item.nameTokens.some((t) => query.intentTokens.includes(t));
  // A phrase that names a risky tool's whole subject and nothing else's
  // ("late fee" -> apply_late_fee) is asking for it; "recurring invoice" names
  // five tools, so it is not.
  const subject = (item: IndexedTool<T>) => item.nameTokens.filter((t) => t !== item.risk?.verb);
  const subjectCount = new Map<string, number>();
  for (const it of index) subjectCount.set(subject(it).join("_"), (subjectCount.get(subject(it).join("_")) ?? 0) + 1);
  const namesSubject = (item: IndexedTool<T>) => {
    const sub = subject(item);
    return sub.length >= 2 && subjectCount.get(sub.join("_")) === 1 && sub.every((t) => query.words.includes(t));
  };
  const unlocked = (item: IndexedTool<T>) =>
    query.terms.includes(item.name) ||
    (item.risk?.verb !== undefined && namesSubject(item)) ||
    (item.risk?.verb !== undefined && query.asked.includes(item.risk.verb)) ||
    (item.risk?.unlock !== undefined && query.words.some((w) => item.risk!.unlock!.test(w)));
  const demoted = (item: IndexedTool<T>) => item.risk !== undefined && !unlocked(item);
  const ranked = visible.map(({ item, score }) => ({ item, score: score + (asked(item) ? VERB_BONUS : 0) }));
  ranked.sort((a, b) =>
    Number(demoted(a.item)) - Number(demoted(b.item)) || b.score - a.score || byName(a.item.tool.name, b.item.tool.name));

  const serving = (id: string) => visible.some(({ item }) => item.strongIds.has(id) || item.weakIds.has(id));
  return {
    hits: ranked,
    unserved: query.ids.filter((id) => !serving(id)),
    hiddenUnavailable: query.diagnostic ? 0 : matched.length - visible.length,
  };
}

/** Locale-independent: same order on every host. */
function byName(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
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
  scored.sort((a, b) => a.contains - b.contains || a.dist - b.dist || b.tokenHits - a.tokenHits || byName(a.name, b.name));
  return scored.slice(0, max).map((s) => s.name);
}
