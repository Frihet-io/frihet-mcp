/**
 * Deterministic discovery index behind `search_tools` / `describe_tool`.
 *
 * Lexical only: no embeddings, no network, no randomness. Same catalog and same
 * query always produce the same ordered result. Quality is gated by the golden
 * corpus and the held-out set in `__tests__/fixtures/discovery-intents*.json`.
 *
 * SAFETY is structural, never a word list:
 *  S1 Fiscal ids. Any standalone 3-digit token 100-999 (bare, with a suffix such
 *     as 420bis, after any model word, spelled out) and any number after a model
 *     marker is an id ATTEMPT. Exact ids that a tool's name/title/description
 *     serves are served; every other attempt is reported `unserved`. A model
 *     tool for a different id never appears, and an id never drops non-fiscal
 *     matches ("factura de 300 euros" still lists invoice tools).
 *  S2 Read-only first. The tool annotation `readOnlyHint` is the only safety
 *     signal. A non-read-only tool may be top-1 only when the query's HEAD verb
 *     (after courtesy/clitic prefixes) is a write verb for that tool AND the
 *     query names the tool's whole object (delete_client_contact is not a
 *     "delete client"), or it is named exactly. Otherwise the best read-only
 *     match leads, and when no read-only tool matches at all, mutating matches
 *     are withheld.
 *
 * LEXICONS (not structural, and meant to grow): the verb families, the ES noun
 * lexicon and the tax-regime words below. They decide RELEVANCE and which
 * regime note to print; safety does not depend on them.
 *
 * RELEVANCE is lexical: the full ES/EN description is searchable (accent
 * insensitive), verb families weigh tool-name verbs, and a small ES noun
 * lexicon maps to tool-name tokens. Tools without a deployed backend are hidden
 * unless the query carries `include:unavailable`.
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
  /** annotations.readOnlyHint: the safety signal for ranking. */
  readOnly: boolean;
}

export interface IndexedTool<T extends DiscoverableTool = DiscoverableTool> {
  tool: T;
  name: string;
  title: string;
  /** name + title, folded. */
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
}

export interface ParsedQuery {
  /** Search terms after verb/id removal, lexicon translations appended. */
  terms: string[];
  /** Id attempts as typed (folded): "420", "420bis", "42o", "4200", "0303". */
  ids: string[];
  /** Subset of `ids` that followed a model word ("modelo 420"); the rest were bare numbers. */
  markedIds: string[];
  /** Id attempts beyond the cap, not considered. */
  idsDropped: number;
  /** `include:unavailable` was present. */
  diagnostic: boolean;
  /** Folded alphanumeric words of the query. */
  words: string[];
  /** The query was longer than the matching window (ids were read from all of it). */
  truncated: boolean;
  /** Kind of the HEAD verb: read, act (write/destructive), or other (noun / unknown verb). */
  mode: "read" | "act" | "other";
  /** No verb at all: reading is the safe default, so list tools get a nudge. */
  defaultRead: boolean;
  /** Tool-name verbs asked for by any verb family in the query. */
  primary: string[];
  secondary: string[];
  /** Tool verbs / name tokens the HEAD verb unlocks for mutating tools. */
  headPrimary: string[];
  headTokens: string[];
  /** Something besides the verb was named ("delete client"); a bare verb ("delete") names no object. */
  hasObject: boolean;
  /** Tool-name tokens any verb in the query implies (paid, credit, attendance): relevance, not unlock. */
  nameTokens: string[];
  /** Object tokens the verbs imply (conciliar -> invoice): count as named for unlock. */
  covers: string[];
  /** The first noun after the verb, singularised and translated: "crea un webhook para ... factura" acts on the webhook. */
  object: string[];
  /** Singularised noun tokens of the query (original + translated). */
  nouns: string[];
  /** A plural noun asks for a collection (list), a singular one for one record (get). */
  plural: boolean;
  /** Tax regimes named by the query (folded words). Explicit tax words must literally appear in a result. */
  regimes: string[];
  /** Regime families the query belongs to: canary, ceuta, sii, corporate, other. */
  regimeKeys: string[];
  /** The query text exceeded ID_WINDOW characters: ids after this offset were not read. */
  idsCutAt: number | undefined;
}

export interface SearchOutcome<T extends DiscoverableTool> {
  hits: Array<{ item: IndexedTool<T>; score: number }>;
  /** Id attempts no in-scope tool serves. */
  unserved: string[];
  /** Matching tools withheld because they are not deployed. */
  hiddenUnavailable: number;
  /** Matching tools that change data, withheld because the query did not ask for that action. */
  withheldMutating: number;
  /** An action verb was asked, but every matching tool acts on a different object: those tools' names. */
  unmetAction: string[];
}

const DIAGNOSTIC_TOKEN = /(?<![^\s])include:unavailable(?![^\s])/g;
const TEXT_WINDOW = 256;
const ID_WINDOW = 4096;
const MAX_IDS = 8;
const MAX_TERMS = 12;

/** Filler and courtesy words: never terms, and skipped when finding the head verb. */
const STOPWORDS = new Set([
  "the", "an", "of", "for", "to", "and", "or", "in", "on", "my", "me", "how", "do", "does", "can", "could", "would", "with", "by", "is", "it", "a", "at", "from",
  "i", "we", "you", "us", "will", "are", "am", "have", "not", "want", "need", "like", "please", "pls", "let", "lets", "just", "also", "all",
  "el", "la", "los", "las", "un", "una", "de", "del", "para", "por", "con", "y", "o", "e", "u", "en", "mi", "mis", "como", "que", "al", "lo", "se", "su", "sus", "a",
  "quiero", "quisiera", "necesito", "necesitamos", "puedes", "podrias", "podeis", "podria", "ayudame", "ayuda", "favor", "ya", "oye", "hola", "hey", "toca",
]);

/** Words that introduce a model number in the languages seen so far. Used to drop the word from the terms. */
const MODEL_MARKERS = new Set([
  "modelo", "modelos", "model", "models", "mod", "modele", "modell", "modello", "eredua", "form", "formulario", "formulaire", "formular", "declaracion",
]);
const NUMBER_PREFIX = new Set(["n", "no", "num", "numero", "number", "nr"]);
const YEAR = /^(?:19|20)\d{2}$/;

/**
 * Tax regimes with no deployed tool (LEXICON). `filter` words are tax names a
 * result must literally mention; place names only mark the regime (national
 * VAT models never apply there) and do not filter.
 */
const REGIMES: Readonly<Record<string, { key: string; filter: boolean }>> = {
  igic: { key: "canary", filter: true }, aiem: { key: "canary", filter: true },
  canarias: { key: "canary", filter: false }, canario: { key: "canary", filter: false }, canaria: { key: "canary", filter: false },
  canary: { key: "canary", filter: false }, tenerife: { key: "canary", filter: false }, lanzarote: { key: "canary", filter: false },
  fuerteventura: { key: "canary", filter: false }, gomera: { key: "canary", filter: false }, lapalma: { key: "canary", filter: false },
  elhierro: { key: "canary", filter: false },
  ipsi: { key: "ceuta", filter: true }, ceuta: { key: "ceuta", filter: false }, melilla: { key: "ceuta", filter: false },
  sii: { key: "sii", filter: true },
  sociedades: { key: "corporate", filter: true }, corporate: { key: "corporate", filter: true },
  arbitrio: { key: "other", filter: true }, indirecte: { key: "other", filter: true },
};
/** Only used to choose the wording of the fiscal hint, never to read ids or rank. */
const FISCAL_TOPIC = new Set(["iva", "vat", "irpf", "igic", "ipsi", "aiem", "sii", "impuesto", "impuestos", "tax", "taxes", "modelo", "modelos", "aeat", "hacienda", "trimestre", "sociedades", "corporate", "declaracion", "impost", "arbitrio"]);

export function touchesFiscal(query: ParsedQuery): boolean {
  return query.ids.length > 0 || query.words.some((w) => FISCAL_TOPIC.has(w));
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
  /** Object tokens the verb itself implies, so the query need not repeat them ("conciliar" implies an invoice). */
  covers?: readonly string[];
  /** State words stay searchable text as well as implying an intent. */
  keep?: boolean;
  /** false: the words are nouns/adjectives. They weigh results but never name a HEAD verb. */
  verb?: false;
}

const VERB_FAMILIES: readonly VerbFamily[] = [
  // --- read
  { kind: "read", words: ["list", "listar", "lista", "listado", "listame", "show", "mostrar", "muestra", "muestrame", "mostrame", "mostra", "view", "ensena", "ensename", "pasame", "dame", "dime", "cuentame", "tell", "give", "pull"], primary: ["list"], secondary: ["get", "search", "report", "status"] },
  { kind: "read", words: ["ver", "veo"], primary: ["list", "get"], secondary: ["search", "report", "status"] },
  { kind: "read", words: ["get", "obtener", "obtiene", "consultar", "consulta", "read", "leer", "review", "revisar", "revisa", "check", "chequear", "comprobar", "inspect", "prepare", "preparar", "prepara", "calcular", "calcula", "calculate", "compute"], primary: ["get"], secondary: ["list", "search", "report", "status", "read"] },
  { kind: "read", words: ["search", "buscar", "busca", "find", "encontrar", "localizar", "look"], primary: ["search", "list"], secondary: ["get"] },
  { kind: "read", verb: false, words: ["status", "estado", "state", "history", "historial"], primary: ["status", "get"], secondary: ["list"] },
  { kind: "read", verb: false, words: ["report", "informe"], primary: ["report", "get"], secondary: ["list"] },
  { kind: "read", verb: false, keep: true, words: ["overdue", "vencida", "vencidas", "vencido", "vencidos", "pendiente", "pendientes", "unpaid", "impagada", "impagadas", "impagadas", "outstanding"], primary: ["list", "search"], secondary: ["report"] },
  { kind: "read", verb: false, keep: true, words: ["paid", "pagada", "pagadas", "pagado", "pagados", "cobrada", "cobradas"], primary: ["list", "search"] },
  // --- write (non-destructive)
  { kind: "write", words: ["create", "crear", "crea", "registrar", "registra", "record", "add", "anadir", "anade", "agregar", "agrega", "log", "emitir", "emite", "issue", "hacer", "haz", "apuntar", "apunta", "meter", "mete", "generar", "genera", "generate", "pedir", "pide", "request", "solicitar", "book", "reservar", "start", "make", "build"], primary: ["create", "add", "log", "issue"] },
  // Billing someone is creating an invoice for them.
  { kind: "write", words: ["bill", "facturar"], primary: ["create"], tokens: ["invoice"] },
  { kind: "write", verb: false, words: ["new", "nuevo", "nueva", "nuevos", "nuevas"], primary: ["create", "add"] },
  { kind: "write", words: ["update", "actualizar", "actualiza", "editar", "edita", "edit", "modificar", "modifica", "modify", "change", "cambiar", "cambia", "corregir", "corrige", "amend"], primary: ["update"] },
  { kind: "write", words: ["send", "enviar", "envia", "mandar", "manda", "email", "mail"], primary: ["send"] },
  { kind: "write", words: ["mark", "marcar", "marca"], primary: ["mark"] },
  { kind: "write", words: ["pay", "pagar", "paga", "cobrar", "cobra", "charge", "collect", "settle"], primary: ["mark"], tokens: ["paid", "payment"] },
  // rectificar/abonar a invoice = credit note (its documented path)
  { kind: "write", words: ["rectificar", "rectifica", "abonar", "abona", "credit"], primary: ["create"], tokens: ["credit"], covers: ["note"] },
  { kind: "write", verb: false, words: ["rectificativa", "rectificativo"], primary: ["create"], tokens: ["credit"], covers: ["note"] },
  { kind: "write", words: ["conciliar", "concilia", "reconcile", "match", "casar", "casa"], primary: ["match"], covers: ["invoice"] },
  { kind: "write", words: ["categorizar", "categoriza", "categorize", "clasificar", "clasifica", "classify"], primary: ["categorize"] },
  { kind: "write", words: ["pausar", "pausa", "pause"], primary: ["pause"] },
  { kind: "write", words: ["reanudar", "reanuda", "resume", "retomar", "retoma", "unpause", "continuar"], primary: ["resume"] },
  { kind: "write", words: ["aprobar", "aprueba", "approve"], primary: ["approve"] },
  { kind: "write", words: ["invitar", "invita", "invite"], primary: ["invite"] },
  { kind: "write", words: ["fichar", "ficha", "clock", "punch"], primary: ["clock"], tokens: ["attendance"] },
  { kind: "write", words: ["duplicar", "duplica", "duplicate", "clonar"], primary: ["duplicate"] },
  // --- act (destructive, charging, regulatory)
  { kind: "act", words: ["delete", "borrar", "borra", "eliminar", "elimina", "remove", "quitar", "quita", "suprimir", "trash", "wipe", "destroy", "erase", "echar", "kick"], primary: ["delete", "remove"] },
  // Cancelling an invoice is delete_invoice's documented path (a sent invoice is cancelled, not destroyed).
  { kind: "act", words: ["cancel", "cancelar", "cancela", "anular", "anula", "void"], primary: ["cancel", "void", "delete"] },
  { kind: "act", words: ["apply", "aplicar", "aplica"], primary: ["apply"] },
  { kind: "act", words: ["refund", "reembolsar", "reembolsa", "devolver", "devuelve", "reimburse"], primary: ["refund"] },
  { kind: "act", words: ["reject", "rechazar", "rechaza", "deny", "denegar", "deniega"], primary: ["reject"] },
  { kind: "act", words: ["submit", "presentar", "presenta", "file", "declarar", "declara"], primary: ["submit", "resubmit"] },
  { kind: "act", words: ["resubmit", "reenviar", "reenvia", "reintentar", "reintenta", "retry"], primary: ["resubmit", "submit"] },
  { kind: "act", words: ["close", "cerrar", "cierra"], primary: ["close"] },
  { kind: "act", words: ["reopen", "reabrir", "reabre"], primary: ["reopen"] },
  { kind: "act", words: ["run", "ejecutar", "ejecuta", "lanzar", "lanza", "launch"], primary: ["run"] },
];
const KNOWN_TOOL_VERBS = new Set(VERB_FAMILIES.flatMap((f) => [...f.primary, ...(f.secondary ?? [])]));
const FAMILY_WORDS = new Set(VERB_FAMILIES.flatMap((f) => f.words));
/** Phrases whose meaning is not their words: normalised to one verb before parsing. */
const PHRASES: ReadonlyArray<[RegExp, string]> = [
  [/\bdar? de alta\b/g, "crear"],
  [/\bla palma\b/g, "lapalma"],
  [/\bel hierro\b/g, "elhierro"],
  [/\bdar? de baja\b/g, "eliminar"],
  [/\bdar por (?:cobrad[oa]s?|pagad[oa]s?)\b/g, "marcar pagada"],
  [/\bset up\b/g, "create"],
  [/\bgive (?:the )?money back\b/g, "refund"],
  [/\bkick(?:ed)? out\b/g, "kick"],
  [/\bpunch (in|out)\b/g, "clock $1"],
  [/\bdias? libres?\b/g, "ausencia"],
  [/\btime off\b/g, "leave"],
];
const VERB_BONUS = 4;
const TOKEN_BONUS = 8;

/** Clitic imperatives ("anulame", "muestrame") reduce to the family word. */
function declitic(w: string): string {
  if (FAMILY_WORDS.has(w)) return w;
  const m = /(?:nos|les|los|las|me|te|le|lo|la|se)$/.exec(w);
  if (m && w.length > m[0].length + 2) {
    const stem = w.slice(0, -m[0].length);
    if (FAMILY_WORDS.has(stem)) return stem;
  }
  return w;
}

/* ------------------------------------------------------------------ */
/*  Noun lexicon: ES query words -> tool-name tokens                   */
/* ------------------------------------------------------------------ */

const LEXICON: Readonly<Record<string, readonly string[]>> = {
  factura: ["invoice"], gasto: ["expense"], cliente: ["client"], presupuesto: ["quote"], proveedor: ["vendor"], producto: ["product"],
  deposito: ["deposit"], anticipo: ["deposit"], venta: ["sale"], movimiento: ["transaction"], banco: ["bank"], bancario: ["bank"], cuenta: ["account"],
  ausencia: ["leave"], vacacion: ["leave"], vacaciones: ["leave"], equipo: ["team"], miembro: ["member"], hora: ["time"], tiempo: ["time"], fichaje: ["time", "entry", "attendance"],
  nota: ["note"], contacto: ["contact"], recurrente: ["recurring"], periodo: ["period"], cierre: ["close"], reserva: ["reservation"],
  nomina: ["payroll"], permiso: ["permission"], credito: ["credit"], rectificativa: ["credit"], recargo: ["late", "fee"], mora: ["late"], demora: ["late"], interes: ["late", "fee"],
  extra: ["overtime"], salida: ["out"], entrada: ["in"], plantilla: ["template"], regla: ["rule"], asiento: ["entry"], dominio: ["domain"],
  cocina: ["kitchen"], comanda: ["kitchen", "ticket"], anomalia: ["anomaly"], resumen: ["summary"], mensual: ["monthly"], trimestral: ["quarterly"], impuesto: ["tax"],
  negocio: ["business"], contexto: ["context"], busqueda: ["search"], enlace: ["link"], serie: ["series"], compra: ["purchase"],
  orden: ["order"], reembolso: ["refund"], devolucion: ["refund"], webhook: ["webhook"], terminal: ["terminal"], propiedad: ["property"],
  empleado: ["employee"], horas: ["time"], tarea: ["task"], ahora: ["now"], electronica: ["einvoice"], electronico: ["einvoice"], estado: ["status"],
  fraccionado: ["estimated"], pago: ["payment"], pagada: ["paid"], pagado: ["paid"], cobrada: ["paid"], cobrado: ["paid"], pagaron: ["paid"], rol: ["role"],
  customer: ["client"], supplier: ["vendor"], accountant: ["member", "team"], contador: ["member", "team"], colleague: ["member", "team"], teammate: ["member", "team"], companero: ["member", "team"],
  vacation: ["leave"], hours: ["time"], hour: ["time"], holiday: ["leave"], pto: ["leave"], booking: ["reservation"], spend: ["expense"], spent: ["expense"], gastar: ["expense"], everything: ["global"], todo: ["global"], user: ["member"], workspace: ["team"], ejercicio: ["period"], contable: ["accounting"],
};

/* ------------------------------------------------------------------ */
/*  Normalisation                                                      */
/* ------------------------------------------------------------------ */

/** Lowercase and strip diacritics so "esté" == "este", "facturación" == "facturacion". */
function fold(s: string): string {
  return s.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase();
}

function wordsOf(s: string): string[] {
  // "3,005" is one number: whole-word search for 3005 must find it.
  return fold(s).replace(/(?<=\d)[,.](?=\d{3}\b)/g, "").split(/[^a-z0-9]+/).filter(Boolean);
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
    subject: nameTokens.filter((t, i) => i !== verbIndex && t !== "frihet" && t !== "to" && t !== "for").map(singular),
  };
}

/* ------------------------------------------------------------------ */
/*  Query parsing                                                      */
/* ------------------------------------------------------------------ */

/** A digit-led token with any suffix ("420bis", "30x", "4.20", "0415"), or O-for-0 typos ("o420"). */
const NUMBER_LIKE = /^(?:\d[0-9a-z.]*|o+\d[0-9o]*)$/;
/** Standalone: 100-999 with an optional alphabetic suffix ("303", "420bis"), 030-039 ("036"), or a zero-padded 4-digit ("0303"). */
const STANDALONE = /^(?:[1-9]\d{2}[a-z]{0,5}|03\d|0\d{3})$/;
/** English contractions, expanded before head-verb detection ("I'd like to clock in"). */
function expandContractions(s: string): string {
  return s
    .replace(/[\u2018\u2019`\u00b4]/g, "'")
    .replace(/\blet's\b/g, "let us")
    .replace(/\bcan't\b/g, "can not")
    .replace(/\bwon't\b/g, "will not")
    .replace(/\bshan't\b/g, "shall not")
    .replace(/n't\b/g, " not")
    .replace(/'ll\b/g, " will")
    .replace(/'d\b/g, " would")
    .replace(/'re\b/g, " are")
    .replace(/'ve\b/g, " have")
    .replace(/'m\b/g, " am");
}
/** A bare number followed by one of these is an amount, not a model number ("pagué 347 euros"). */
const CURRENCY = new Set(["euro", "euros", "eur", "usd", "dolar", "dolares", "dollar", "dollars", "gbp", "libras", "pounds"]);
const JOINERS = new Set(["y", "and", "or", "e", "o", "u"]);

const ES_HUNDREDS: Readonly<Record<string, number>> = {
  doscientos: 200, doscientas: 200, trescientos: 300, trescientas: 300, cuatrocientos: 400, cuatrocientas: 400, quinientos: 500, quinientas: 500,
  seiscientos: 600, seiscientas: 600, setecientos: 700, setecientas: 700, ochocientos: 800, ochocientas: 800, novecientos: 900, novecientas: 900, ciento: 100,
};
const UNITS: Readonly<Record<string, number>> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9,
};
const TENS: Readonly<Record<string, number>> = {
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
  diez: 10, once: 11, doce: 12, trece: 13, catorce: 14, quince: 15, veinte: 20, treinta: 30, cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70, ochenta: 80, noventa: 90,
};

/** "cuatrocientos veinte", "four hundred and twenty" -> 420 (hundreds word required). */
function spelledId(tokens: readonly string[], i: number): { id: string; len: number } | undefined {
  const t = tokens[i]!;
  let value = ES_HUNDREDS[t];
  let j = i + 1;
  if (value === undefined) {
    const u = UNITS[t];
    if (u === undefined || tokens[i + 1] !== "hundred") return undefined;
    value = u * 100;
    j = i + 2;
  }
  const afterJoiner = (k: number) => (tokens[k] === "and" || tokens[k] === "y" ? k + 1 : k);
  const tens = TENS[tokens[afterJoiner(j)] ?? ""];
  if (tens !== undefined) {
    value += tens;
    j = afterJoiner(j) + 1;
    if (tens >= 20) {
      const unit = UNITS[tokens[afterJoiner(j)] ?? ""];
      if (unit !== undefined) { value += unit; j = afterJoiner(j) + 1; }
    }
  } else {
    const unit = UNITS[tokens[afterJoiner(j)] ?? ""];
    if (unit !== undefined) { value += unit; j = afterJoiner(j) + 1; }
  }
  return { id: String(value), len: j - i };
}

interface IdScan { ids: Map<string, boolean>; consumed: Set<number>; yearAfterMarker: boolean }

/**
 * Read model-id attempts from ALL tokens (never the truncated window), so a
 * long query can neither hide nor forge an id.
 */
function scanIds(tokens: readonly string[]): IdScan {
  const ids = new Map<string, boolean>();
  const consumed = new Set<number>();
  let yearAfterMarker = false;
  const add = (id: string, marked: boolean) => { ids.set(id, (ids.get(id) ?? false) || marked); };
  for (let i = 0; i < tokens.length; i++) {
    if (consumed.has(i)) continue;
    const tok = tokens[i]!;
    const glued = /^(modelo|model|mod|m)[._#-]*(\d[0-9a-z.]*|o+\d[0-9o]*)$/.exec(tok);
    if (glued && (glued[1] !== "m" || /^\d{3}$/.test(glued[2]!))) { consumed.add(i); add(glued[2]!, true); continue; }
    for (const m of tok.matchAll(NAME_MODEL)) { add(m[1]!, true); consumed.add(i); }
    if (MODEL_MARKERS.has(tok)) {
      let j = i + 1;
      while (j < tokens.length && NUMBER_PREFIX.has(tokens[j]!)) { consumed.add(j); j++; }
      // A run of number-like tokens, possibly joined by "y/and/or": "modelos 303 y 420".
      while (j < tokens.length) {
        const t = tokens[j]!;
        if (/^\d$/.test(t)) {
          // "modelo 4 2 0": single digits read as one number.
          let k = j; let joined = "";
          while (k < tokens.length && /^\d$/.test(tokens[k]!)) { joined += tokens[k]; consumed.add(k); k++; }
          add(joined, true); j = k; continue;
        }
        if (NUMBER_LIKE.test(t)) {
          consumed.add(j);
          if (YEAR.test(t)) yearAfterMarker = true; else add(t.replace(/\.+$/, ""), true);
          j++; continue;
        }
        if (JOINERS.has(t) && j + 1 < tokens.length && NUMBER_LIKE.test(tokens[j + 1]!)) { consumed.add(j); j++; continue; }
        break;
      }
      continue;
    }
    if (STANDALONE.test(tok)) {
      consumed.add(i);
      if (!CURRENCY.has(tokens[i + 1] ?? "")) add(tok, false);
      continue;
    }
    const spelled = spelledId(tokens, i);
    if (spelled) {
      for (let k = 0; k < spelled.len; k++) consumed.add(i + k);
      add(spelled.id, i > 0 && (MODEL_MARKERS.has(tokens[i - 1]!) || NUMBER_PREFIX.has(tokens[i - 1]!)));
    }
  }
  return { ids, consumed, yearAfterMarker };
}

export function parseQuery(raw: string): ParsedQuery {
  const folded = fold(raw);
  // Ids are read from the first ID_WINDOW characters; the caller is told when the rest was not read.
  const idsCutAt = folded.length > ID_WINDOW ? ID_WINDOW : undefined;
  let full = expandContractions(folded.slice(0, ID_WINDOW));
  const truncated = full.length > TEXT_WINDOW;
  const diagnostic = DIAGNOSTIC_TOKEN.test(full);
  DIAGNOSTIC_TOKEN.lastIndex = 0;
  if (diagnostic) full = full.replace(DIAGNOSTIC_TOKEN, " ");
  // "da de baja a Marta": a person, not a thing; with no noun of its own it means a team member.
  const personObject = /\bdar? de baja a (?!(?:un|una|el|la|los|las|mi|mis|mis)\b)[a-z]+/.test(full);
  for (const [re, to] of PHRASES) full = full.replace(re, to);
  const cleaned = full
    .replace(/(\d)\s*€/g, "$1 euros")
    .replace(/\be[- ]invoice/g, "einvoice")
    .replace(/\be[- ]factura/g, "efactura")
    .replace(/n\.?[º°]\.?/g, " n ")
    .replace(/(?<=\d)[-–—/,;&+](?=\d)/g, " ");

  const tokens = cleaned.split(/\s+/).map((t) => t.replace(/^[^\w]+|[^\w]+$/g, "")).filter(Boolean);
  const scan = scanIds(tokens);
  const yearSeen = scan.yearAfterMarker || (tokens.some((t) => YEAR.test(t)) && tokens.some((t) => MODEL_MARKERS.has(t)));
  const sortedIds = [...scan.ids.keys()].sort();
  const hasIds = sortedIds.length > 0;

  // Matching window: the first TEXT_WINDOW characters, on token boundaries.
  const windowIdx: number[] = [];
  let used = 0;
  tokens.forEach((t, i) => { used += t.length + 1; if (used <= TEXT_WINDOW + 1) windowIdx.push(i); });
  const windowTokens = windowIdx.map((i) => tokens[i]!);
  const dropMarkers = hasIds || yearSeen;

  const terms0 = windowIdx
    .filter((i) => !scan.consumed.has(i))
    .map((i) => tokens[i]!)
    .filter((t) => !(dropMarkers && (MODEL_MARKERS.has(t) || NUMBER_PREFIX.has(t))))
    .filter((t) => !YEAR.test(t) || !yearSeen);
  const content = terms0.filter((t) => t.length >= 2 && !STOPWORDS.has(t));
  // A query of only stopwords still searches, instead of silently browsing.
  const base = (content.length > 0 || hasIds || yearSeen ? content : terms0).slice(0, MAX_TERMS);

  // Verb families any word names; the HEAD verb alone decides what a mutating tool may do.
  const words = wordsOf(windowTokens.join(" "));
  const normalised = words.map(declitic);
  const hit = VERB_FAMILIES.filter((f) => normalised.some((w) => f.words.includes(w)));
  const headWord = normalised.find((w) => !STOPWORDS.has(w));
  const headFamily = headWord === undefined ? undefined : VERB_FAMILIES.find((f) => f.verb !== false && f.words.includes(headWord));
  const verbWords = new Set(hit.filter((f) => !f.keep).flatMap((f) => f.words));
  const isVerbWord = (t: string) => verbWords.has(t) || verbWords.has(declitic(t));
  const rest = base.filter((t) => !isVerbWord(t));
  // Verb intent only when something besides the verb remains ("registrar gasto");
  // a bare verb ("delete") keeps plain lexical search. With ids, verbs are never terms.
  const useIntent = hit.length > 0 && rest.length > 0;
  const searchTerms = useIntent || hasIds ? rest : base;

  const primary = new Set<string>();
  const secondary = new Set<string>();
  if (useIntent) {
    // A write/act verb counts only as the HEAD ("how many hours did my team log" does not ask to log).
    for (const f of hit) {
      if (f.kind !== "read" && f !== headFamily) continue;
      f.primary.forEach((v) => primary.add(v));
      (f.secondary ?? []).forEach((v) => secondary.add(v));
    }
    for (const v of primary) secondary.delete(v);
  }
  // "refund status", "submit history": a verb followed by a read noun names a thing to READ, not an action.
  const readNoun = hit.some((f) => f.kind === "read" && f.verb === false && !f.keep);
  const unlockHead = headFamily !== undefined && !readNoun;
  const mode: ParsedQuery["mode"] = headFamily === undefined || !unlockHead ? (headFamily?.kind === "read" ? "read" : "other") : headFamily.kind === "read" ? "read" : "act";
  const defaultRead = hit.length === 0 && !hasIds;

  const nouns = new Set<string>();
  const terms: string[] = [];
  let firstObject: string[] = [];
  for (const t of new Set(searchTerms)) {
    if (!terms.includes(t)) terms.push(t);
    const s = singular(t);
    nouns.add(s);
    // ES plurals of -al/-or/-on/-en/-ar words: "trimestrales" -> "trimestral".
    const es = t.replace(/(al|or|on|en|ar)es$/, "$1");
    const translated = LEXICON[s] ?? LEXICON[t] ?? LEXICON[es] ?? [];
    for (const en of translated) { nouns.add(singular(en)); if (!terms.includes(en)) terms.push(en); }
    if (firstObject.length === 0) firstObject = [s, ...translated.map(singular)];
  }

  if (personObject && terms.length === searchTerms.length) {
    for (const en of ["member", "team"]) { nouns.add(en); terms.push(en); }
  }
  const regimeWords = [...new Set(tokens.filter((w) => REGIMES[w] !== undefined))];

  return {
    terms: terms.slice(0, MAX_TERMS + 6),
    ids: sortedIds.slice(0, MAX_IDS),
    markedIds: sortedIds.slice(0, MAX_IDS).filter((id) => scan.ids.get(id)),
    idsDropped: Math.max(0, sortedIds.length - MAX_IDS),
    diagnostic,
    words,
    truncated,
    mode,
    defaultRead,
    primary: [...primary].sort(),
    secondary: [...secondary].sort(),
    headPrimary: unlockHead ? [...headFamily!.primary] : [],
    headTokens: unlockHead && headFamily!.tokens ? [...headFamily!.tokens] : [],
    nameTokens: [...new Set(hit.flatMap((f) => f.tokens ?? []))].sort(),
    covers: [...new Set(hit.flatMap((f) => f.covers ?? []))].sort(),
    hasObject: useIntent,
    object: firstObject,
    nouns: [...nouns].sort(),
    plural: searchTerms.some((t) => singular(t) !== t && t.length > 4),
    regimes: regimeWords,
    regimeKeys: [...new Set(regimeWords.map((w) => REGIMES[w]!.key))].sort(),
    idsCutAt,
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
  // A tax regime we have no tool for: the national fiscal tools (VAT models, e-invoice, ...) are not its neighbours.
  const regimeOut = query.regimeKeys.length > 0 && query.regimes.length > 0 && query.words.some((w) => FISCAL_TOPIC.has(w));

  // A term that names only one to three tools ("ticketbai") says more than "invoice" (forty tools).
  const rare = new Set(query.terms.filter((t) => t.length >= 4 && scope.filter((it) => it.name.includes(t)).length <= 3 && scope.some((it) => it.name.includes(t))));
  const matched: Array<{ item: IndexedTool<T>; score: number }> = [];
  for (const item of scope) {
    const strong = query.ids.filter((id) => item.strongIds.has(id)).length;
    const weak = query.ids.filter((id) => !item.strongIds.has(id) && item.weakIds.has(id)).length;
    const lexical = lexicalScore(item, query.terms);
    if (strong + weak > 0) { matched.push({ item, score: lexical + strong * 6 + weak * 3 }); continue; }
    // A model tool for ANOTHER id is never a result, whatever else it matches.
    if (idSet.size > 0 && item.strongIds.size > 0) continue;
    if (query.terms.length === 0) {
      // Browse (no text, no id): everything. With an id and no text only id tools qualified above.
      if (idSet.size === 0) matched.push({ item, score: 0 });
      continue;
    }
    if (lexical === 0) continue;
    // A tax regime we have no tool for: a result must literally mention it, or it is a neighbour.
    if (regimeOut && query.regimes.some((r) => !item.words.has(r))) continue;
    if (regimeOut && !item.tool.unavailable && (item.tool.group === "fiscal" || item.strongIds.size > 0 || item.weakIds.size > 0)) continue;
    // Fit: the verb the tool performs and the nouns its name is about.
    let fit = 0;
    if (item.verb !== undefined) {
      if (query.primary.includes(item.verb)) fit += VERB_BONUS;
      else if (query.secondary.includes(item.verb)) fit += VERB_BONUS / 2;
    }
    if (item.nameTokens.some((t) => query.nameTokens.includes(t))) fit += TOKEN_BONUS;
    const hits = item.subject.filter((s) => nouns.has(s)).length;
    if (query.object.length > 0 && item.subject.some((s) => query.object.includes(s))) fit += 1;
    // A tool matched only through its description is not penalised for its name's length.
    if (hits > 0) fit += 2 * hits - (item.subject.length - hits);
    // "facturas" lists, "factura" gets one (a tie-break between equally good verbs).
    if (item.verb === "list" || item.verb === "search") fit += query.plural ? 0.5 : 0;
    else if (item.verb === "get") fit += query.plural ? 0 : 0.5;
    // No verb: reading is the safe default (fractions: a tie-break, never stronger than one match).
    if (query.defaultRead && item.verb !== undefined) {
      fit += item.verb === "list" ? 0.5 : ["get", "search", "report", "status"].includes(item.verb) ? 0.25 : -0.25;
    }
    for (const t of rare) if (item.name.includes(t)) fit += 3;
    matched.push({ item, score: lexical + fit });
  }

  const available = query.diagnostic ? matched : matched.filter(({ item }) => !item.tool.unavailable);
  // No id typed: a topical query ("annual IVA summary") must not list every model summary.
  // Only the best-scoring model tools stay; ties stay together.
  const modelScores = idSet.size === 0 && query.terms.length > 0 && !query.diagnostic ? available.filter(({ item }) => item.strongIds.size > 0).map((m) => m.score) : [];
  const bestModel = modelScores.length > 0 ? Math.max(...modelScores) : 0;
  const visible = available.filter(({ item, score }) => modelScores.length === 0 || item.strongIds.size === 0 || score >= bestModel);
  visible.sort((a, b) => b.score - a.score || byName(a.item.tool.name, b.item.tool.name));

  // S2: only the HEAD verb unlocks a mutating tool for top-1, and only when the query names the
  // tool's WHOLE object ("delete client" does not unlock delete_client_contact). Or name it exactly.
  const covered = new Set([...nouns, ...query.words, ...query.words.map((w) => w.replace(/s$/, "")), ...query.nameTokens, ...query.covers]);
  const coversObject = (item: IndexedTool<T>) => !query.hasObject || item.subject.every((t) => covered.has(t));
  const unlocked = (item: IndexedTool<T>) =>
    query.terms.includes(item.name) ||
    (((item.verb !== undefined && query.headPrimary.includes(item.verb)) ||
      item.nameTokens.some((t) => query.headTokens.includes(t))) && coversObject(item));
  const safe = (item: IndexedTool<T>) => item.tool.readOnly || unlocked(item);
  let kept = visible;
  // (Diagnostic listings of undeployed tools are not executable, so there is nothing to protect.)
  if (!query.diagnostic && query.terms.length > 0 && kept.length > 0 && !safe(kept[0]!.item)) {
    const firstRead = kept.findIndex(({ item }) => item.tool.readOnly);
    if (firstRead >= 0) {
      // The best read-only match leads; mutating tools stay behind it.
      kept = [kept[firstRead]!, ...kept.slice(0, firstRead), ...kept.slice(firstRead + 1)];
    } else {
      // Nothing read-only matched: a mutation the query did not ask for is withheld.
      kept = kept.filter(({ item }) => safe(item));
    }
  }

  const withheldMutating = visible.length - kept.length;
  const actedOn = kept.some(({ item }) => !item.tool.readOnly && unlocked(item));
  const unmetAction = query.mode === "act" && !actedOn
    ? kept.filter(({ item }) => !item.tool.readOnly && item.verb !== undefined && query.headPrimary.includes(item.verb)).slice(0, 3).map(({ item }) => item.tool.name)
    : [];
  const serving = (id: string) => kept.some(({ item }) => item.strongIds.has(id) || item.weakIds.has(id));
  return {
    hits: kept,
    unserved: query.ids.filter((id) => !serving(id)),
    hiddenUnavailable: query.diagnostic ? 0 : matched.length - available.length,
    withheldMutating,
    unmetAction,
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
