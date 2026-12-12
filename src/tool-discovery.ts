/**
 * Deterministic discovery index behind `search_tools` / `describe_tool`.
 *
 * Lexical only: no embeddings, no network, no randomness. Same catalog and same
 * query always produce the same ordered result. Quality is gated by the golden
 * corpus `__tests__/fixtures/discovery-intents.json`.
 *
 * Structure (each rule is general over tool NAMES, not per-query results):
 *  1. Text: the FULL ES/EN description is searchable, accent-insensitive.
 *  2. Fiscal ids: a number-like token near modelo/modelos/model/mod/m/nº (any
 *     suffix, any length) is an id ATTEMPT. Only an exact 3-digit id served by a
 *     tool's name/title (strong) or description (weak) serves; the rest is
 *     reported unserved. A neighbouring model is never a substitute.
 *  3. Intent = verb family + nouns. Verb words map to tool-name verbs; ES nouns
 *     map to tool-name tokens through a small lexicon. A tool that fits (verb,
 *     and every noun in its name) outranks tools that merely mention the words.
 *  4. Risk: tools whose first/last name token is destructive, charging or a
 *     regulatory submission are demoted unless the query is an ACT intent that
 *     names that verb. A READ intent (list/show/status/ver/consultar, state
 *     words) never unlocks them. Risky tools matched only through description
 *     text are dropped when not unlocked.
 *  5. Tools without a deployed backend are hidden unless `include:unavailable`.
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
  /** name + title, folded: "matched by name or title" (not description only). */
  nameTitle: string;
  haystack: string;
  words: ReadonlySet<string>;
  strongIds: ReadonlySet<string>;
  weakIds: ReadonlySet<string>;
  /** Verb of the tool name (first or last known verb token), if any. */
  verb: string | undefined;
  nameTokens: readonly string[];
  /** Name tokens minus the verb, singularised: what the tool is ABOUT. */
  subject: readonly string[];
  /** Destructive / charging / regulatory-submission tools. */
  risk: { verb?: string; unlock?: RegExp } | undefined;
}

export interface ParsedQuery {
  /** Search terms after verb/id removal, lexicon translations appended. */
  terms: string[];
  /** Id attempts exactly as typed (folded): "420", "420bis", "42o", "4150". */
  ids: string[];
  /** Id attempts beyond the cap, not considered. */
  idsDropped: number;
  /** `include:unavailable` was present. */
  diagnostic: boolean;
  /** Folded alphanumeric words of the query. */
  words: string[];
  /** The query text was longer than the matching window (ids were read from all of it). */
  truncated: boolean;
  mode: "read" | "act" | "other";
  /** No verb at all: reading is the safe default, so list tools get a nudge. */
  defaultRead: boolean;
  /** Tool verbs asked for, most specific first (weights below). */
  primary: string[];
  secondary: string[];
  /** Tool-name tokens that fulfil the intent (strong bonus). */
  nameTokens: string[];
  /** Singularised noun tokens of the query (original + translated). */
  nouns: string[];
}

export interface SearchOutcome<T extends DiscoverableTool> {
  hits: Array<{ item: IndexedTool<T>; score: number }>;
  /** Id attempts no in-scope tool serves. */
  unserved: string[];
  /** Matching tools withheld because they are not deployed. */
  hiddenUnavailable: number;
}

const DIAGNOSTIC_TOKEN = /(?<![^\s])include:unavailable(?![^\s])/g;
const TEXT_WINDOW = 256;
const ID_WINDOW = 4096;
const MAX_IDS = 8;
const MAX_TERMS = 12;

const STOPWORDS = new Set([
  "the", "an", "of", "for", "to", "and", "or", "in", "on", "my", "me", "how", "do", "can", "with", "by", "is", "it", "a", "at", "from",
  "el", "la", "los", "las", "un", "una", "de", "del", "para", "por", "con", "y", "o", "e", "u", "en", "mi", "mis", "como", "que", "al", "lo", "se", "su", "sus",
]);

/** Fiscal context: with these around, a bare 3-digit number is a model number. */
const FISCAL_CONTEXT = new Set([
  "modelo", "modelos", "model", "models", "mod", "igic", "ipsi", "aiem", "iva", "vat", "aeat", "atc", "impuesto", "impuestos", "tax", "taxes",
  "form", "formulario", "declaracion", "declaraciones", "canarias", "canary", "ceuta", "melilla", "hacienda", "tributaria", "trimestral",
  "anual", "return", "number", "numero", "num", "no", "nr", "n", "prepare", "preparar", "calcular", "calculate", "file", "filing", "declarar", "declare", "liquidar",
]);

export function touchesFiscal(query: ParsedQuery): boolean {
  return query.ids.length > 0 || query.words.some((w) => FISCAL_CONTEXT.has(w) && w !== "n" && w !== "no" && w !== "form" && w !== "number" && w !== "return");
}

/* ------------------------------------------------------------------ */
/*  Verb families                                                      */
/* ------------------------------------------------------------------ */

type Kind = "read" | "act" | "write";
interface VerbFamily {
  words: readonly string[];
  kind: Kind;
  /** Tool-name verbs that fulfil the query verb best (full bonus). */
  primary: readonly string[];
  /** Also acceptable (half bonus). */
  secondary?: readonly string[];
  /** Tool-name tokens that fulfil it ("pagar" -> paid/payment). */
  tokens?: readonly string[];
  /** State words stay searchable text as well as implying an intent. */
  keep?: boolean;
}

const VERB_FAMILIES: readonly VerbFamily[] = [
  // --- read
  { kind: "read", words: ["list", "listar", "lista", "listado", "show", "mostrar", "muestra", "view"], primary: ["list"], secondary: ["get", "search", "report", "status"] },
  { kind: "read", words: ["ver"], primary: ["list", "get"], secondary: ["search", "report", "status"] },
  { kind: "read", words: ["get", "obtener", "obtiene", "consultar", "consulta", "read", "leer", "review", "revisar", "revisa", "check", "comprobar"], primary: ["get"], secondary: ["list", "search", "report", "status", "read"] },
  { kind: "read", words: ["search", "buscar", "busca", "find", "encontrar", "localizar"], primary: ["search", "list"], secondary: ["get"] },
  { kind: "read", words: ["status", "estado", "state", "history", "historial"], primary: ["status", "get"], secondary: ["list"] },
  { kind: "read", words: ["report", "informe"], primary: ["report", "get"], secondary: ["list"] },
  { kind: "read", keep: true, words: ["overdue", "vencida", "vencidas", "vencido", "vencidos", "pendiente", "pendientes", "unpaid", "impagada", "impagadas", "outstanding"], primary: ["list", "search"], secondary: ["report"] },
  // --- write (non-destructive)
  { kind: "write", words: ["create", "crear", "crea", "registrar", "registra", "record", "add", "anadir", "anade", "agregar", "agrega", "alta", "nuevo", "nueva", "new", "log", "emitir", "emite", "issue"], primary: ["create", "add", "log", "issue"] },
  { kind: "write", words: ["update", "actualizar", "actualiza", "editar", "edita", "modificar", "modifica", "change", "cambiar"], primary: ["update"] },
  { kind: "write", words: ["send", "enviar", "envia", "mandar", "manda", "email", "mail"], primary: ["send"] },
  { kind: "write", words: ["mark", "marcar", "marca"], primary: ["mark"] },
  { kind: "write", words: ["pay", "pagar", "paga", "cobrar", "cobra", "cobro", "charge", "collect", "settle"], primary: ["mark"], tokens: ["paid", "payment"] },
  // "paid" is a state: "ver facturas pagadas" lists, "marcar factura pagada" marks (the mark verb adds its own primary).
  { kind: "read", keep: true, words: ["paid", "pagada", "pagadas", "pagado", "pagados"], primary: ["list", "search"], tokens: ["paid"] },
  // rectificar/abonar a invoice = credit note (its documented path)
  { kind: "write", words: ["rectificar", "rectifica", "rectificativa", "rectificativo", "abonar", "abona", "credit"], primary: ["create"], tokens: ["credit"] },
  { kind: "write", words: ["conciliar", "concilia", "reconcile", "match"], primary: ["match"] },
  { kind: "write", words: ["categorizar", "categoriza", "categorize"], primary: ["categorize"] },
  { kind: "write", words: ["pausar", "pausa", "pause"], primary: ["pause"] },
  { kind: "write", words: ["reanudar", "reanuda", "resume"], primary: ["resume"] },
  { kind: "write", words: ["aprobar", "aprueba", "approve"], primary: ["approve"] },
  { kind: "write", words: ["invitar", "invita", "invite"], primary: ["invite"] },
  { kind: "write", words: ["fichar", "ficha", "clock"], primary: ["clock"], tokens: ["attendance"] },
  { kind: "write", words: ["duplicar", "duplica", "duplicate"], primary: ["duplicate"] },
  { kind: "write", words: ["pausar"], primary: ["pause"] },
  // --- act (destructive, charging, regulatory)
  { kind: "act", words: ["delete", "borrar", "borra", "eliminar", "elimina", "remove", "quitar", "quita", "suprimir"], primary: ["delete", "remove"] },
  // Cancelling an invoice is delete_invoice's documented path (a sent invoice is cancelled, not destroyed).
  { kind: "act", words: ["cancel", "cancelar", "cancela", "anular", "anula", "void"], primary: ["cancel", "void", "delete"] },
  { kind: "act", words: ["apply", "aplicar", "aplica"], primary: ["apply"] },
  { kind: "act", words: ["refund", "reembolsar", "reembolsa", "devolver", "devuelve"], primary: ["refund"] },
  { kind: "act", words: ["reject", "rechazar", "rechaza"], primary: ["reject"] },
  { kind: "act", words: ["submit", "resubmit", "presentar", "presenta", "reenviar", "reenvia"], primary: ["submit", "resubmit"] },
  { kind: "act", words: ["close", "cerrar", "cierra", "reopen", "reabrir", "reabre"], primary: ["close", "reopen"] },
  { kind: "act", words: ["run", "ejecutar", "ejecuta"], primary: ["run"] },
];
const KNOWN_TOOL_VERBS = new Set(VERB_FAMILIES.flatMap((f) => [...f.primary, ...(f.secondary ?? [])]));
const FAMILY_WORDS = new Set(VERB_FAMILIES.flatMap((f) => f.words));
/** Words that precede the real head verb ("quiero borrar la factura"). */
const POLITE = new Set(["quiero", "quisiera", "necesito", "please", "want", "need", "like", "would", "could", "puedes", "podrias", "ayuda", "help", "por", "favor"]);
const VERB_BONUS = 4;
/** Tax regimes with no near-substitute: a result must actually mention them. */
const REGIME_TERMS = new Set(["igic", "ipsi", "aiem"]);
const TOKEN_BONUS = 6;

/**
 * First or last name token of these means the tool destroys, charges, or files
 * with a regulator. ("period_close_status" is a read: close is in the middle.)
 */
const RISKY_TOOL_VERBS = new Set(["delete", "remove", "apply", "refund", "cancel", "void", "reject", "submit", "resubmit", "close", "reopen", "run"]);
/** Risky for another reason: unlocked only by the topic word, never by "send". */
const RISKY_UNLOCK_WORDS: Readonly<Record<string, RegExp>> = {
  send_einvoice: /^(?:einvoice|einvoices|efactura|facturae|electronic\w*|electronica\w*|peppol|ubl|xml)$/,
};

/* ------------------------------------------------------------------ */
/*  Noun lexicon: ES query words -> tool-name tokens                   */
/* ------------------------------------------------------------------ */

const LEXICON: Readonly<Record<string, readonly string[]>> = {
  factura: ["invoice"], gasto: ["expense"], cliente: ["client"], presupuesto: ["quote"], proveedor: ["vendor"], producto: ["product"],
  deposito: ["deposit"], venta: ["sale"], movimiento: ["transaction"], banco: ["bank"], bancario: ["bank"], cuenta: ["account"],
  ausencia: ["leave"], vacacion: ["leave"], equipo: ["team"], miembro: ["member"], hora: ["time"], tiempo: ["time"], fichaje: ["time", "attendance"],
  nota: ["note"], contacto: ["contact"], recurrente: ["recurring"], periodo: ["period"], cierre: ["close"], reserva: ["reservation"],
  nomina: ["payroll"], permiso: ["permission"], credito: ["credit"], rectificativa: ["credit"], recargo: ["late", "fee"], mora: ["late"],
  extra: ["overtime"], salida: ["out"], entrada: ["in"], plantilla: ["template"], regla: ["rule"], asiento: ["entry"], dominio: ["domain"],
  cocina: ["kitchen"], anomalia: ["anomaly"], resumen: ["summary"], mensual: ["monthly"], trimestral: ["quarterly"], impuesto: ["tax"],
  negocio: ["business"], contexto: ["context"], busqueda: ["search"], enlace: ["link"], serie: ["series"], compra: ["purchase"],
  orden: ["order"], reembolso: ["refund"], devolucion: ["refund"], webhook: ["webhook"], terminal: ["terminal"], propiedad: ["property"],
  empleado: ["employee"], horas: ["time"], tarea: ["task"], ahora: ["now"], electronica: ["einvoice"], electronico: ["einvoice"], estado: ["status"], fraccionado: ["estimated"], pago: ["payment"],
};

/* ------------------------------------------------------------------ */
/*  Normalisation                                                      */
/* ------------------------------------------------------------------ */

/** Lowercase and strip diacritics so "esté" == "este", "facturación" == "facturacion". */
function fold(s: string): string {
  return s.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase();
}

function wordsOf(s: string): string[] {
  return fold(s).split(/[^a-z0-9]+/).filter(Boolean);
}

/** Crude singular: invoices -> invoice, entries -> entry, clientes -> cliente. Same on both sides. */
function singular(w: string): string {
  if (w.length > 4 && w.endsWith("ies")) return `${w.slice(0, -3)}y`;
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("us") && !w.endsWith("is")) return w.slice(0, -1);
  return w;
}

const NAME_MODEL = /(?<![a-z])modelo_(\d{3})(?!\d)/g;
const TEXT_MODEL = /(?<![a-z])modelo[\s_]*(\d{3})(?!\d)/g;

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
  const title = fold(tool.title);
  const nameTokens = name.split("_").filter(Boolean);
  const first = nameTokens[0];
  const last = nameTokens[nameTokens.length - 1];
  const verb = first !== undefined && KNOWN_TOOL_VERBS.has(first) ? first
    : last !== undefined && KNOWN_TOOL_VERBS.has(last) ? last
    : nameTokens.find((t) => KNOWN_TOOL_VERBS.has(t));
  const verbIndex = verb === undefined ? -1 : (first === verb ? 0 : last === verb ? nameTokens.length - 1 : nameTokens.indexOf(verb));
  return {
    tool,
    name,
    title,
    nameTitle: `${name} ${title}`,
    // Same fields the pre-index search used, so every prior hit stays a hit.
    haystack: fold(`${tool.name} ${tool.title} ${tool.summary} ${tool.group}`),
    words: new Set(wordsOf(`${tool.name} ${tool.title} ${tool.description}`)),
    strongIds: new Set([...idsIn(NAME_MODEL, name), ...idsIn(TEXT_MODEL, title)]),
    weakIds: new Set(idsIn(TEXT_MODEL, fold(tool.description))),
    verb,
    nameTokens,
    subject: nameTokens.filter((t, i) => i !== verbIndex && t !== "frihet").map(singular),
    risk: riskOf(name, nameTokens),
  };
}

/* ------------------------------------------------------------------ */
/*  Query parsing                                                      */
/* ------------------------------------------------------------------ */

const MODEL_MARKERS = new Set(["modelo", "modelos", "model", "models", "mod"]);
const NUMBER_PREFIX = new Set(["n", "no", "num", "numero", "number", "nr"]);
const YEAR = /^(?:19|20)\d{2}$/;
/** A digit-led token with any suffix ("420bis", "30x", "42o", "0415"), or O-for-0 typos ("o420"). */
const NUMBER_LIKE = /^(?:\d[0-9a-z]*|o+\d[0-9o]*)$/;

interface IdScan { ids: Set<string>; consumed: Set<number>; yearSeen: boolean }

/**
 * Read model-id attempts from tokens. Runs over the FULL query (not the
 * truncated matching window), so a long query cannot hide or forge an id.
 */
function scanIds(tokens: readonly string[]): IdScan {
  const ids = new Set<string>();
  const consumed = new Set<number>();
  let yearSeen = false;
  const take = (i: number, tok: string) => {
    consumed.add(i);
    if (YEAR.test(tok)) { yearSeen = true; return; }
    ids.add(tok);
  };
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const glued = /^(modelo|model|mod|m)[._-]?(\d[0-9a-z]*|o+\d[0-9o]*)$/.exec(tok);
    if (glued && (glued[1] !== "m" || /^\d{3}$/.test(glued[2]!))) { consumed.add(i); take(i, glued[2]!); continue; }
    for (const m of tok.matchAll(NAME_MODEL)) { ids.add(m[1]!); }
    if (!MODEL_MARKERS.has(tok)) continue;
    let j = i + 1;
    while (j < tokens.length && NUMBER_PREFIX.has(tokens[j]!)) { consumed.add(j); j++; }
    // Run of number-like tokens joined by "y/and/or/e".
    while (j < tokens.length) {
      const t = tokens[j]!;
      if (NUMBER_LIKE.test(t)) { take(j, t); j++; continue; }
      if (["y", "and", "or", "e", "o", "u"].includes(t) && j + 1 < tokens.length && NUMBER_LIKE.test(tokens[j + 1]!)) { consumed.add(j); j++; continue; }
      break;
    }
  }
  return { ids, consumed, yearSeen };
}

export function parseQuery(raw: string): ParsedQuery {
  const full = fold(raw).slice(0, ID_WINDOW);
  const truncated = full.length > TEXT_WINDOW;
  const diagnostic = DIAGNOSTIC_TOKEN.test(full);
  DIAGNOSTIC_TOKEN.lastIndex = 0;
  const cleaned = (diagnostic ? full.replace(DIAGNOSTIC_TOKEN, " ") : full)
    .replace(/n\.?[º°]\.?/g, " n ")
    .replace(/(?<=\d)[-–—/,;&+](?=\d)/g, " ");

  const tokens = cleaned.split(/\s+/).map((t) => t.replace(/^[^\w]+|[^\w]+$/g, "")).filter(Boolean);
  const scan = scanIds(tokens);

  // Bare 3-digit numbers are model numbers when everything else is fiscal
  // context, a stopword or a verb ("presentar 303 y 420", "IGIC 420 Canarias", "303-420").
  const nonNumeric = tokens.filter((t) => !/^\d+$/.test(t));
  const bareOk = nonNumeric.every((t) => FISCAL_CONTEXT.has(t) || STOPWORDS.has(t) || FAMILY_WORDS.has(t));
  tokens.forEach((t, i) => { if (/^\d{3}$/.test(t) && bareOk && !scan.consumed.has(i)) { scan.consumed.add(i); scan.ids.add(t); } });

  const sortedIds = [...scan.ids].sort();
  const idSet = new Set(sortedIds);

  // Matching window: the first TEXT_WINDOW chars on a word boundary. Ids were read from all of it.
  let windowText = cleaned;
  if (windowText.length > TEXT_WINDOW) {
    const cut = windowText.lastIndexOf(" ", TEXT_WINDOW);
    windowText = windowText.slice(0, cut > 0 ? cut : 0);
  }
  const windowTokens = windowText.split(/\s+/).map((t) => t.replace(/^[^\w]+|[^\w]+$/g, "")).filter(Boolean);
  const hasIds = idSet.size > 0 || scan.yearSeen;

  const terms0 = windowTokens.filter((t) => {
    if (idSet.has(t) || YEAR.test(t) && scan.yearSeen) return false;
    if (idSet.size > 0 && (MODEL_MARKERS.has(t) || NUMBER_PREFIX.has(t))) return false;
    if (NUMBER_PREFIX.has(t) && windowTokens.some((x) => MODEL_MARKERS.has(x))) return false;
    return !/^(?:modelo|model|mod|m)[._-]?(?:\d[0-9a-z]*|o+\d[0-9o]*)$/.test(t);
  });
  const content = terms0.filter((t) => t.length >= 2 && !STOPWORDS.has(t));
  // A query of only stopwords still searches, instead of silently browsing.
  const base = (content.length > 0 || hasIds ? content : terms0).slice(0, MAX_TERMS);

  // Intent: every verb family any word names (words come from the whole window).
  const words = wordsOf(windowText);
  const hit = VERB_FAMILIES.filter((f) => words.some((w) => f.words.includes(w)));
  const verbWords = new Set(hit.filter((f) => !f.keep).flatMap((f) => f.words));
  const rest = base.filter((t) => !verbWords.has(t));
  // Verb intent only when something besides the verb remains ("registrar gasto");
  // a bare verb ("delete") keeps plain lexical search.
  const useIntent = !hasIds && hit.length > 0 && rest.length > 0;
  const searchTerms = useIntent ? rest : base;

  const primary = new Set<string>();
  const secondary = new Set<string>();
  const nameTokens = new Set<string>();
  if (useIntent) {
    for (const f of hit) {
      f.primary.forEach((v) => primary.add(v));
      (f.secondary ?? []).forEach((v) => secondary.add(v));
      (f.tokens ?? []).forEach((v) => nameTokens.add(v));
    }
    for (const v of primary) secondary.delete(v);
  }
  // Mode: any read word makes it a READ intent (never unlocks a risky tool);
  // else an act verb makes it an ACT intent; else unknown (demote by default).
  // Head verb: the first content word. "refund status" reads (status wins),
  // "period close" is a noun phrase (close is not its head), "cancelar factura" acts.
  const head = words.find((w) => !STOPWORDS.has(w) && !POLITE.has(w));
  const headIsAct = head !== undefined && VERB_FAMILIES.some((f) => f.kind === "act" && f.words.includes(head));
  const mode: ParsedQuery["mode"] = hit.some((f) => f.kind === "read" && !f.keep) ? "read" : headIsAct ? "act" : "other";
  // With no verb at all, reading is the safe default.
  const defaultRead = hit.length === 0 && !hasIds;

  const nouns = new Set<string>();
  const terms: string[] = [];
  for (const t of searchTerms) {
    terms.push(t);
    const s = singular(t);
    nouns.add(s);
    // ES plurals of -al/-or/-on/-en/-ar words: "trimestrales" -> "trimestral".
    const es = t.replace(/(al|or|on|en|ar)es$/, "$1");
    for (const en of LEXICON[s] ?? LEXICON[t] ?? LEXICON[es] ?? []) { nouns.add(singular(en)); if (!terms.includes(en)) terms.push(en); }
  }

  return {
    terms: terms.slice(0, MAX_TERMS + 6),
    ids: sortedIds.slice(0, MAX_IDS),
    idsDropped: Math.max(0, sortedIds.length - MAX_IDS),
    diagnostic,
    words,
    truncated,
    mode,
    defaultRead,
    primary: [...primary].sort(),
    secondary: [...secondary].sort(),
    nameTokens: [...nameTokens].sort(),
    nouns: [...nouns].sort(),
  };
}

/* ------------------------------------------------------------------ */
/*  Scoring and ranking                                                */
/* ------------------------------------------------------------------ */

function lexicalScore(item: IndexedTool, terms: readonly string[]): number {
  let score = 0;
  for (const t of terms) {
    if (/^\d+$/.test(t)) {
      // Numbers are identifiers: whole-word only ("30" must not match "303").
      if (item.words.has(t)) score += 1;
      continue;
    }
    // Short terms are whole words only ("vat" must not match "reservations").
    if (t.length >= 4 ? item.haystack.includes(t) : item.words.has(t)) {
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

/** Locale-independent: same order on every host. */
function byName(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function searchIndex<T extends DiscoverableTool>(
  index: readonly IndexedTool<T>[],
  query: ParsedQuery,
  group?: string,
): SearchOutcome<T> {
  const scope = index.filter((it) => !group || it.tool.group === group);
  const idSet = new Set(query.ids);
  const nouns = new Set(query.nouns);
  const regimes = query.words.filter((w) => REGIME_TERMS.has(w));

  const matched: Array<{ item: IndexedTool<T>; score: number }> = [];
  for (const item of scope) {
    const lexical = lexicalScore(item, query.terms);
    if (idSet.size > 0) {
      // Exact ids only: the tool must name one of them. Never fuzzy.
      const strong = query.ids.filter((id) => item.strongIds.has(id)).length;
      const weak = query.ids.filter((id) => !item.strongIds.has(id) && item.weakIds.has(id)).length;
      if (strong + weak === 0) continue;
      matched.push({ item, score: lexical + strong * 6 + weak * 3 });
      continue;
    }
    if (query.terms.length > 0 && lexical === 0) continue;
    if (regimes.length > 0 && !regimes.every((r) => item.words.has(r))) continue;
    // Fit: the verb the tool performs and the nouns its name is about.
    let fit = 0;
    if (query.terms.length > 0) {
      if (item.verb !== undefined) {
        if (query.primary.includes(item.verb)) fit += VERB_BONUS;
        else if (query.secondary.includes(item.verb)) fit += VERB_BONUS / 2;
      }
      // Fulfilment tokens (paid, credit, attendance) mean "do it"; a READ intent ("ver facturas pagadas") lists instead.
      if (query.mode !== "read" && item.nameTokens.some((t) => query.nameTokens.includes(t))) fit += TOKEN_BONUS;
      const hits = item.subject.filter((s) => nouns.has(s)).length;
      // A tool matched only through its description is not penalised for its name's length.
      if (hits > 0) fit += 2 * hits - (item.subject.length - hits);
      // No verb: reading is the safe default; writing tools are not what a bare noun asks for.
      // (Fractions: a tie-break between equally good text matches, never stronger than one.)
      if (query.defaultRead && item.verb !== undefined) {
        fit += item.verb === "list" ? 0.5 : ["get", "search", "report", "status"].includes(item.verb) ? 0.25 : -0.25;
      }
    }
    matched.push({ item, score: lexical + fit });
  }

  const visible = query.diagnostic ? matched : matched.filter(({ item }) => !item.tool.unavailable);

  // Risky tools (destructive, charging, regulatory submission): unlocked only by
  // an ACT intent naming their verb, an exact tool name, their topic word, or a
  // phrase that is that tool's whole subject. A READ intent never unlocks them.
  const subjectKey = (item: IndexedTool<T>) => item.subject.join("_");
  const subjectCount = new Map<string, number>();
  for (const it of index) subjectCount.set(subjectKey(it), (subjectCount.get(subjectKey(it)) ?? 0) + 1);
  const namesSubject = (item: IndexedTool<T>) =>
    item.subject.length >= 2 && subjectCount.get(subjectKey(item)) === 1 && item.subject.every((s) => nouns.has(s) || query.words.includes(s));
  const unlocked = (item: IndexedTool<T>) =>
    query.terms.includes(item.name) ||
    (query.mode === "act" && item.risk?.verb !== undefined && query.primary.includes(item.risk.verb)) ||
    (query.mode !== "read" && item.risk?.verb !== undefined && namesSubject(item)) ||
    (query.mode !== "read" && item.risk?.unlock !== undefined && query.words.some((w) => item.risk!.unlock!.test(w)));
  const mentionsByName = (item: IndexedTool<T>) => query.terms.some((t) => item.nameTitle.includes(t));
  // Not unlocked: dropped outright on a READ intent or when only the description
  // mentions the query; otherwise kept but demoted below every other match.
  const kept = idSet.size > 0 || query.terms.length === 0
    ? visible
    : visible.filter(({ item }) => item.risk === undefined || unlocked(item) || (query.mode !== "read" && mentionsByName(item)));
  const demoted = (item: IndexedTool<T>) => item.risk !== undefined && !unlocked(item);
  kept.sort((a, b) =>
    Number(demoted(a.item)) - Number(demoted(b.item)) || b.score - a.score || byName(a.item.tool.name, b.item.tool.name));

  const serving = (id: string) => kept.some(({ item }) => item.strongIds.has(id) || item.weakIds.has(id));
  return {
    hits: kept,
    unserved: query.ids.filter((id) => !serving(id)),
    hiddenUnavailable: query.diagnostic ? 0 : matched.length - visible.length,
  };
}

/* ------------------------------------------------------------------ */
/*  Close-name suggestions                                             */
/* ------------------------------------------------------------------ */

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
