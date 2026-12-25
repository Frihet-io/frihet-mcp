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
 *  S3 Removal is asked, never assumed (#385). Two held-back classes, one definition
 *     each (indexTool), and the #385 corpus gate checks both against its fixture:
 *     REMOVING = effect-policy permanent_delete, a privilege_change whose name verb
 *     removes (remove_team_member), and leave_cancel; PRIVILEGE = the other
 *     privilege_change tools, which grant or change access.
 *     ENVELOPE (#394 review rounds 8 and 9, the last pass of searchIndex): a removing tool
 *     in the top 3 never ranks above the place main gives it, whatever the query says.
 *     Main's order is this same ranker run on the query as main reads it (parse with
 *     `intent` false; the grid gate compares it with main's frozen answers). So the #385
 *     intent layer cannot put in the top 3 a removal that main does not (it can list one at
 *     #4 or #5). The next rules do not run with "include:unavailable"; the envelope does.
 *     With no removal asked (no removal verb, a negated one, or one in a relative clause)
 *     removing tools leave the top 3, and so does one about another object. The tool of the
 *     object a removal names keeps main's place when another rule would put it lower. A
 *     privilege tool is held back unless a request (not a question or a read) has a word
 *     for access, a role or a permission, or adds someone to the team; the envelope bounds
 *     it as well, so it is never in the top 3 above main's place.
 *
 * LEXICONS (not structural, and meant to grow): the verb families, the ES noun
 * lexicon and the tax-regime words below. They decide RELEVANCE and which
 * regime note to print. S1/S2 do not depend on them. S3 reads the removal verbs
 * and the negators from them: a missing word never puts in the top 3 a
 * removal main does not, but it can cost recall.
 *
 * RELEVANCE is lexical: the full ES/EN description is searchable (accent
 * insensitive), verb families weigh tool-name verbs, and a small ES noun
 * lexicon maps to tool-name tokens. Tools without a deployed backend are hidden
 * unless the query carries `include:unavailable`.
 */

import { WRITE_EFFECTS } from "./write-effects.js";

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
  /** Input field names (camelCase as declared). Indexed as weak, separate evidence; never feeds ids, regimes or safety. */
  inputFields?: readonly string[];
}

export interface IndexedTool<T extends DiscoverableTool = DiscoverableTool> {
  tool: T;
  name: string;
  title: string;
  /** name + title, folded. */
  nameTitle: string;
  haystack: string;
  words: ReadonlySet<string>;
  /** Words of the input field names ("taxId" -> tax, id, taxid). Weak recall evidence only. */
  fieldWords: ReadonlySet<string>;
  strongIds: ReadonlySet<string>;
  weakIds: ReadonlySet<string>;
  /** Verb of the tool name (first or last known verb token), if any. */
  verb: string | undefined;
  nameTokens: readonly string[];
  /** Name tokens minus the verb, singularised: what the tool is ABOUT. */
  subject: readonly string[];
  /** #385 S3 REMOVING: permanent_delete, a revoking privilege_change (remove_team_member) or leave_cancel. Equals the corpus' objects.*.removing. */
  removing?: boolean;
  /** #385 S3 PRIVILEGE: a privilege_change that grants or changes access (not a removal): held back unless the query asks for it. */
  privilege?: boolean;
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
  /**
   * Only a noun phrase: no verb, and every content word is a known noun (any lexicon), a modifier such as "old" or
   * "latest", or a number ("facture", "kunden", "gamla offerter", "la factura del cliente"). Optional: absent = false.
   */
  bareNoun?: boolean;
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
  /**
   * The query asks to correct, rectify or void something (a credit-note intent) and names no explicit
   * deletion verb. Deleting tools then never rank in the top 3 (#331 UP-04): rectifying is not removing.
   */
  correction?: boolean;
  /**
   * Voiding an invoice ("anula la factura", "void invoice") with no correction or deletion word. Both legal
   * paths are offered: the reversible credit-note draft first, the cancellation of the named object second.
   */
  voiding?: boolean;
  /** The HEAD verb is destructive/regulatory (kind "act"): it may only unlock a tool about the query's object. */
  headDestructive?: boolean;
  /**
   * The query asks to remove or void something (#385): a deletion/voiding verb or an implicit idiom, neither negated
   * nor inside a relative clause. Absent = no removal asked.
   */
  removal?: boolean;
  /**
   * Object candidates after the first one, in order (each: the noun singularised plus its translations), without
   * possessors ("del cliente"). Used when the first noun is not a domain noun ("borra la ultima factura del cliente").
   */
  laterObjects?: string[][];
  /**
   * Object candidates after the first removal verb ("fix the invoice and delete the client" removes the client). For a
   * clitic removal ("delete it", "borralo"), its one antecedent, or none.
   */
  removalObjects?: string[][];
  /** Owner nouns after a genitive preposition ("o rascunho DA FATURA"), in order: the removal target when no other noun names a tool. */
  genitiveObjects?: string[][];
  /** Words the query protects (#385 review round 3): the object of a negated removal verb or of a keep verb (dropUnaskedRemoval), with translations. */
  protectedObjects?: string[][];
  /** A removal verb was negated and dropped, with a protected object ("don't delete the invoice, fix it"). */
  negatedRemoval?: boolean;
  /** A removal word was read as part of a name after a preposition (#442, `removalInName`): "envoie la facture de Delete Studio". */
  namedRemoval?: boolean;
  /**
   * The query may ask for a removal in words the parser does not read: a word no family knows, or a removal the parser
   * dropped, stands where a verb would in some part of it ("send it and bin the old one"; see the scan in `parseQuery`),
   * or it names where a removed thing goes or how it ends (`REMOVAL_OUTCOME`, "send the old quote to the bin").
   */
  unknownVerb?: boolean;
  /** A word of `NEGATORS` or French "pas" in the words the parser reads, or "n'" anywhere in the query. Other ways to negate are not seen ("rien", "guere" without "ne"). */
  negates?: boolean;
  /** A removal that does not say what to remove: only a pronoun ("get rid of that", en-076), or a clitic with no single antecedent. */
  vagueRemoval?: boolean;
  /** EN noun-noun compounds ("the old client invoice"): the words that only modify the head noun after them. */
  modifiers?: string[];
  /** A request (not a question or a read) for access, a role or a permission: privilege tools may rank in the top 3. */
  asksAccess?: boolean;
  /** The query adds someone to the team ("add Laura to the team", "new team member"): invite_team_member is asked for. */
  grantsAccess?: boolean;
  /** A credit, debit or delivery note ("nota de credito", "abono", "albaran") is named: client-note tools are not its tools. */
  compoundNote?: boolean;
  /** Tool-name tokens a tool must carry for the HEAD verb's primary bonus ("rectificar" boosts create_credit_note, not create_invoice). */
  boundTokens?: string[];
  /** The query opens with a misspelt removal verb ("elimna el cliente"): it may be a removal, so nothing is held back. */
  unsure?: boolean;
  /** The query read without the #385 intent layer: its order bounds the removing tools (searchIndex, ENVELOPE). */
  scored?: ParsedQuery;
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

/** Lookup tables keyed by user words: no prototype, so "constructor" is just a word (it used to read as an id and a tax regime). */
function table<T>(o: Record<string, T>): Readonly<Record<string, T>> {
  return Object.assign(Object.create(null) as Record<string, T>, o);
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
  "what", "which", "who", "whom", "when", "where", "why", "much", "many", "did", "was", "were", "has", "had", "been", "this", "that", "these", "those", "any", "some", "your", "our", "their",
  "cual", "cuales", "quien", "quienes", "cuanto", "cuanta", "cuantos", "cuantas", "donde", "cuando", "este", "esta", "estos", "estas", "ese", "esa", "esos", "esas", "hay", "tengo", "tiene", "tienen", "tenemos", "nos", "les", "le", "me", "te",
  "quiero", "quisiera", "necesito", "necesitamos", "puedes", "podrias", "podeis", "podria", "ayudame", "ayuda", "favor", "ya", "oye", "hola", "hey", "toca",
  "och", "att", "som", "det", "den", "min", "mitt", "mina", "vara", "har", "kan", "ska", "vill", "vad", "vilka", "vilken", "vilket", "hur", "med", "fran", "till", "alla", "nar", "pa", "ett", "hos", "om", "xremovalx",
]);

/** Words that introduce a model number in the languages seen so far. Used to drop the word from the terms. */
const MODEL_MARKERS = new Set([
  "modelo", "modelos", "model", "models", "mod", "modele", "modell", "modello", "eredua", "form", "formulario", "formulaire", "formular", "declaracion",
]);
const NUMBER_PREFIX = new Set(["n", "no", "num", "numero", "number", "nr"]);
/** Words that only introduce an identifier: never the object of a verb. */
const ID_MARKERS: ReadonlySet<string> = new Set(["id", "ids", "ref", "nr", "num", "numero", "number", "referencia", "reference"]);
const YEAR = /^(?:19|20)\d{2}$/;

/**
 * Tax regimes with no deployed tool (LEXICON). `filter` words are tax names a
 * result must literally mention; place names only mark the regime (national
 * VAT models never apply there) and do not filter.
 */
const REGIMES: Readonly<Record<string, { key: string; filter: boolean }>> = table({
  igic: { key: "canary", filter: true }, aiem: { key: "canary", filter: true },
  canarias: { key: "canary", filter: false }, canario: { key: "canary", filter: false }, canaria: { key: "canary", filter: false },
  canary: { key: "canary", filter: false }, tenerife: { key: "canary", filter: false }, lanzarote: { key: "canary", filter: false },
  fuerteventura: { key: "canary", filter: false }, gomera: { key: "canary", filter: false }, lapalma: { key: "canary", filter: false },
  elhierro: { key: "canary", filter: false },
  ipsi: { key: "ceuta", filter: true }, ceuta: { key: "ceuta", filter: false }, melilla: { key: "ceuta", filter: false },
  sii: { key: "sii", filter: true },
  sociedades: { key: "corporate", filter: true }, corporate: { key: "corporate", filter: true },
  arbitrio: { key: "other", filter: true }, indirecte: { key: "other", filter: true },
});
/** Only used to choose the wording of the fiscal hint, never to read ids or rank. */
const FISCAL_TOPIC = new Set(["iva", "vat", "irpf", "igic", "ipsi", "aiem", "sii", "impuesto", "impuestos", "tax", "taxes", "modelo", "modelos", "aeat", "hacienda", "trimestre", "sociedades", "corporate", "declaracion", "impost", "arbitrio"]);

export function touchesFiscal(query: ParsedQuery): boolean {
  return query.ids.length > 0 || query.words.some((w) => FISCAL_TOPIC.has(w));
}

/* ------------------------------------------------------------------ */
/*  Verb families                                                      */
/* ------------------------------------------------------------------ */

type Kind = "read" | "act" | "write";
export interface VerbFamily {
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
  /** The primary verb bonus goes only to tools that carry one of `tokens` (a credit note is created; an invoice is not). */
  tokenBound?: true;
  /** A correction intent: deleting tools never lead the result unless an explicit deletion verb is present. */
  corrects?: true;
}

const VERB_FAMILIES: readonly VerbFamily[] = [
  // --- read
  { kind: "read", words: ["list", "listar", "lista", "listado", "listame", "show", "mostrar", "muestra", "muestrame", "mostrame", "mostra", "view", "ensena", "ensename", "pasame", "dame", "dime", "cuentame", "tell", "give", "pull", "visa", "hamta", "granska"], primary: ["list"], secondary: ["get", "search", "report", "status"] },
  { kind: "read", words: ["ver", "veo"], primary: ["list", "get"], secondary: ["search", "report", "status"] },
  { kind: "read", words: ["get", "obtener", "obtiene", "consultar", "consulta", "read", "leer", "review", "revisar", "revisa", "check", "chequear", "comprobar", "inspect", "prepare", "preparar", "prepara", "calcular", "calcula", "calculate", "compute", "kontrollera", "jamfor", "sammanfatta", "oppsummera"], primary: ["get"], secondary: ["list", "search", "report", "status", "read"] },
  { kind: "read", words: ["search", "buscar", "busca", "find", "encontrar", "localizar", "look", "sok", "hitta", "leta"], primary: ["search", "list"], secondary: ["get"] },
  { kind: "read", verb: false, words: ["status", "estado", "state", "history", "historial", "historik"], primary: ["status", "get"], secondary: ["list"] },
  { kind: "read", verb: false, words: ["report", "informe", "rapport"], primary: ["report", "get"], secondary: ["list"] },
  { kind: "read", verb: false, keep: true, words: ["overdue", "vencida", "vencidas", "vencido", "vencidos", "pendiente", "pendientes", "unpaid", "impagada", "impagadas", "outstanding", "forfallen", "forfallna", "obetald", "obetalda"], primary: ["list", "search"], secondary: ["report"] },
  // An error named on a record ("the expense is wrong", "la direccion del cliente esta mal") is fixed by updating it
  // (#385 en-130, en-133, es-116, es-118): update is a secondary verb. Never a head; an invoice error is ALSO a
  // credit-note intent (the "rectificativa" rewrite below).
  { kind: "read", verb: false, keep: true, words: ["wrong", "mal", "incorrect", "incorrecto", "incorrecta", "erroneo", "erronea", "equivocado", "equivocada", "mistake", "fel", "felaktig", "felaktigt"], primary: [], secondary: ["update"] },
  { kind: "read", verb: false, keep: true, words: ["paid", "pagada", "pagadas", "pagado", "pagados", "cobrada", "cobradas", "betald", "betalda"], primary: ["list", "search"] },
  // --- write (non-destructive)
  { kind: "write", words: ["create", "crear", "crea", "registrar", "registra", "record", "add", "anadir", "anade", "agregar", "agrega", "log", "emitir", "emite", "issue", "hacer", "haz", "apuntar", "apunta", "meter", "mete", "anotar", "anota", "generar", "genera", "generate", "pedir", "pide", "request", "solicitar", "book", "reservar", "start", "make", "build", "skapa", "registrera", "bokfor", "lagg"], primary: ["create", "add", "log", "issue"] },
  // Billing someone is creating an invoice for them.
  { kind: "write", words: ["bill", "facturar", "fakturera"], primary: ["create"], tokens: ["invoice"] },
  { kind: "write", verb: false, words: ["new", "nuevo", "nueva", "nuevos", "nuevas", "ny", "nytt", "nya"], primary: ["create", "add"] },
  { kind: "write", words: ["update", "actualizar", "actualiza", "editar", "edita", "edit", "modificar", "modifica", "modify", "change", "cambiar", "cambia", "corregir", "corrige", "amend", "fix", "correct", "arreglar", "arregla", "rename", "renombrar", "uppdatera", "andra"], primary: ["update"] },
  { kind: "write", words: ["send", "enviar", "envia", "mandar", "manda", "enviale", "mandale", "skicka"], primary: ["send"] },
  // "email the invoice" sends; "the client's email" names a field: the word stays searchable either way.
  { kind: "write", keep: true, words: ["email", "mail", "epost"], primary: ["send"] },
  { kind: "write", words: ["mark", "marcar", "marca", "markera"], primary: ["mark"] },
  { kind: "write", words: ["pay", "pagar", "paga", "cobrar", "cobra", "charge", "collect", "settle", "betala"], primary: ["mark"], tokens: ["paid", "payment"] },
  // rectificar/abonar a invoice = credit note (its documented path); a draft can still be edited (secondary).
  { kind: "write", words: ["rectificar", "rectifica", "rectify", "abonar", "abona", "credit", "kreditera"], primary: ["create"], secondary: ["update"], tokens: ["credit"], covers: ["note"], tokenBound: true, corrects: true },
  { kind: "write", verb: false, words: ["rectificativa", "rectificativo", "rectificativas", "corrective", "kreditfaktura", "kreditfakturan", "kreditnota", "kreditnotan"], primary: ["create"], secondary: ["update"], tokens: ["credit"], covers: ["note"], tokenBound: true, corrects: true },
  { kind: "write", words: ["conciliar", "concilia", "reconcile", "match", "casar", "casa", "matcha"], primary: ["match"], tokens: ["transaction"], covers: ["invoice", "transaction"] },
  { kind: "write", words: ["categorizar", "categoriza", "categorize", "clasificar", "clasifica", "classify", "kategorisera"], primary: ["categorize"] },
  // Pausing an object with no pause_* tool is updating its status (#385: update_webhook has status paused/inactive;
  // es-168/169/174, en-187/188/194): update is the secondary verb. "deten", "desactiva", "disable", "deactivate" are
  // the same request (es-025, es-168, en-187).
  { kind: "write", words: ["pausar", "pausa", "pause", "stop", "parar", "detener", "detiene", "deten", "frenar", "frena", "suspender", "suspende", "halt", "stoppa", "desactivar", "desactiva", "disable", "deactivate"], primary: ["pause"], secondary: ["update"] },
  { kind: "write", words: ["reanudar", "reanuda", "resume", "retomar", "retoma", "unpause", "continuar", "reactivar", "reactiva", "restart", "ateruppta"], primary: ["resume"], secondary: ["update"] },
  // Accepting a request is approving it (#385 review round 1: "acepta las vacaciones que ha pedido Marta").
  { kind: "write", words: ["aprobar", "aprueba", "approve", "godkann", "aceptar", "acepta", "accept"], primary: ["approve"] },
  { kind: "write", words: ["invitar", "invita", "invite", "bjud"], primary: ["invite"] },
  { kind: "write", words: ["fichar", "ficha", "clock", "punch", "stamplar", "stampla"], primary: ["clock"], tokens: ["attendance"] },
  { kind: "write", words: ["duplicar", "duplica", "duplicate", "clonar", "duplicera"], primary: ["duplicate"] },
  // --- act (destructive, charging, regulatory)
  { kind: "act", words: ["delete", "borrar", "borra", "eliminar", "elimina", "remove", "quitar", "quita", "suprimir", "trash", "wipe", "destroy", "erase", "echar", "kick", "radera",
    // #385 reported-only languages (fr-009..022, it-020, de-009..022, ca-009..022): the plain deletion verbs.
    // "apaga" (pt) is NOT here, nor anywhere: in Spanish it means "switch off" ("apaga el webhook" is a pause).
    "supprime", "supprimer", "cancella", "cancellare", "losche", "loschen", "entferne", "entfernen", "esborra", "esborrar", "togli",
    // pt imperatives (#385 review round 2, class a): "exclua"/"remova" delete in Portuguese. Not the infinitives: Spanish
    // "excluir" filters a list and "remover" stirs.
    "exclua", "exclui", "remova"], primary: ["delete", "remove"] },
  // Cancelling an invoice is delete_invoice's documented path (a sent invoice is cancelled, not destroyed).
  { kind: "act", words: ["cancel", "cancelar", "cancela", "anular", "anula", "void", "makulera", "annullera", "anul"], primary: ["cancel", "void", "delete"] },
  { kind: "act", words: ["apply", "aplicar", "aplica"], primary: ["apply"] },
  { kind: "act", words: ["refund", "reembolsar", "reembolsa", "devolver", "devuelve", "reimburse"], primary: ["refund"] },
  { kind: "act", words: ["reject", "rechazar", "rechaza", "deny", "denegar", "deniega"], primary: ["reject"] },
  { kind: "act", words: ["submit", "presentar", "presenta", "file", "declarar", "declara"], primary: ["submit", "resubmit"] },
  { kind: "act", words: ["resubmit", "reenviar", "reenvia", "reintentar", "reintenta", "retry"], primary: ["resubmit", "submit"] },
  { kind: "act", words: ["close", "cerrar", "cierra"], primary: ["close"] },
  { kind: "act", words: ["reopen", "reabrir", "reabre"], primary: ["reopen"] },
  { kind: "act", words: ["run", "ejecutar", "ejecuta", "lanzar", "lanza", "launch"], primary: ["run"] },
];
/**
 * USER LEXICON: how people say things, mapped to the domain's words. Everything
 * here changes RELEVANCE (which terms are searched, which verbs and tool-name tokens a
 * query implies). It is never read by the id scan or the regime filter. S2 reads the HEAD verb,
 * so a phrase that EMITS a verb ("han abonado" -> "marcar pagada") is flagged `true` and is skipped
 * for questions; the lexicon's own verbs are never destructive.
 */
export interface UserLexicon {
  /** A user noun (folded, singular) -> extra search terms: domain nouns, tool-name tokens, input-field words. */
  synonyms: Readonly<Record<string, readonly string[]>>;
  /**
   * Multi-word phrases whose meaning is not their words, normalised before parsing. A third element `true`
   * marks a rewrite that EMITS A COMMAND (a verb the head-verb rule can act on): those are skipped for questions.
   */
  /** A fourth element replaces the pattern in the #385 intent layer; main's order (`scored`) keeps the first. */
  phrases: ReadonlyArray<readonly [RegExp, string, boolean?, RegExp?]>;
  /** Extra verb/state families (same shape as VERB_FAMILIES). */
  families: readonly VerbFamily[];
}
export const EMPTY_LEXICON: UserLexicon = { synonyms: {}, phrases: [], families: [] };

const KNOWN_TOOL_VERBS = new Set(VERB_FAMILIES.flatMap((f) => [...f.primary, ...(f.secondary ?? [])]));
const FAMILY_WORDS = new Set(VERB_FAMILIES.flatMap((f) => f.words));
/** The explicit deletion verbs ("borrar", "delete", "ta bort" -> delete). "anular"/"cancel" are not among them. */
const DELETE_WORDS: ReadonlySet<string> = new Set(VERB_FAMILIES.find((f) => f.words.includes("delete"))?.words ?? []);
/** Voiding verbs ("anular", "cancel", "void"): on an issued invoice they have two legal paths. */
const VOID_WORDS: ReadonlySet<string> = new Set(VERB_FAMILIES.find((f) => f.words.includes("anular"))?.words ?? []);
/** Tool-name verbs that remove. */
const REMOVING_VERBS = new Set(["delete", "remove", "cancel", "void"]);
/** What the removing tools remove: the last noun of each one's name ("note" of delete_client_note). PARTIES: those who deal, not records. */
const OBJECT_NOUNS: ReadonlySet<string> = new Set(Object.keys(WRITE_EFFECTS).map((n) => n.split("_")).filter((t) => t.some((w) => REMOVING_VERBS.has(w)))
  .map((t) => t.filter((w) => !REMOVING_VERBS.has(w)).pop()!));
const PARTIES: ReadonlySet<string> = new Set(["client", "vendor", "member"]);
/** Prepositions that open the complement of the noun before them. */
const COMPLEMENT = /^(?:for|from|on|in|about|at|by|of|to|para|por|de|del|do|dos|da|das|di|della|sobre|sur|pour|par|du|des|per|pel|fran|till|om|av|fur|von|vom|uber|zu|al|en|pa|auf|aus|bei|beim|im|am|sul|sulla|ur|dans|nel|nella|nell|dal|dalla|dall|na|nas|with|con|com|avec|amb|med|mit)$/;
/** Gender and number of the Romance articles, demonstratives and clitics that carry them. */
const AGREEMENT: Readonly<Record<string, string>> = table(Object.fromEntries(Object.entries({
  ms: "el un este ese aquel al del lo o um do ao il le l", fs: "la una esta esa a uma da della", mp: "los unos estos esos os gli els ls", fp: "las unas estas esas as",
}).flatMap(([form, ws]) => ws.split(" ").map((w) => [w, form]))));
/**
 * The two held-back classes of #385 S3, defined once here (indexTool); the #385 gate checks both against the corpus.
 * REMOVING: effect-policy permanent_delete; a privilege_change whose name verb removes (remove_team_member); and
 * leave_cancel, the one declared exception: effect-policy files it reversible_modify, but it cancels a record. A new
 * reversible tool that removes or cancels a record must be added to REVERSIBLE_REMOVALS (the corpus tripwire does not
 * see reversible_modify tools; the gate's equality check does).
 * PRIVILEGE: the other privilege_change tools, which GRANT or CHANGE access: held back unless the query asks for them.
 */
const REMOVING_EFFECTS: ReadonlySet<string> = new Set(["permanent_delete"]);
const REVERSIBLE_REMOVALS: ReadonlySet<string> = new Set(["leave_cancel"]);
const effectOf = (name: string): string | undefined => (Object.hasOwn(WRITE_EFFECTS, name) ? WRITE_EFFECTS[name]!.effect : undefined);
/** The mark markImplicitRemoval adds after a removal word bound to its object: no S1 hold, no score, no head (a stopword). */
const REMOVAL_MARK = "xremovalx";
/** Words that ask for a removal: the deletion and voiding families plus the implicit-removal mark. */
const REMOVAL_WORDS: ReadonlySet<string> = new Set([...DELETE_WORDS, ...VOID_WORDS, REMOVAL_MARK]);
const isRemovalWord = (w: string) => REMOVAL_WORDS.has(w) || REMOVAL_WORDS.has(declitic(w, REMOVAL_WORDS));

/**
 * Implicit removal, bound to its object (#385 review round 1, F2). A word that MAY remove counts only in the idiom
 * that removes: "baja de proveedor" (not "baja el precio"), "limpia/clean (up)" + a plural object (not "limpia el
 * filtro"), "purge", "discontinue", "descatalogar". The word stays a plain search word and REMOVAL_MARK follows it.
 * A person removed by an idiom is a team member (`person`): "let Pedro go", "cut off Laura's access", "echa a Marta"
 * (not "echa un vistazo"), "saca a Ana del equipo", "revoke Ana's access".
 * A single word main does not read as a removal (COLLOQUIAL: "bin", "fulmina") gets the mark where a clause's verb stands,
 * before a determiner and a domain noun, unless the query names another request (OTHER_REQUEST or a verb: "Ditch the
 * Label invoice needs sending"). pt "tira" only takes someone or something off the team or a record card.
 */
const NOT_A_PERSON = /^(?:the|a|an|this|that|these|those|it|them|me|us|him|her|my|our|your|their|his|its|all|every|off|up|away|out|go|un|una|unos|unas|el|la|los|las|lo|mi|mis|su|sus|perder|andar|correr|volar|llorar|reir|todo|todos|todas|tu|tus|nuestro|nuestra|nuestros|nuestras|vuestro|vuestra|cada|cualquier|alguien|nadie|everyone|everybody|someone|nobody|anymore|again|now|today|tomorrow|yet|already|still|back|once|twice|properly|correctly|automatically|anything|nothing)$/;
/**
 * Where a removed thing goes, or how it ends, in words `fold` leaves without accents (#385). "Cancelled" and "void" count
 * only after a connector ("mark it AS cancelled"): "the cancelled invoices" does not match, "invoices marked as cancelled"
 * does, and so does "a cancelled invoice" ("a" is also the Spanish connector). Only the order of the page reads it, to leave
 * the removing tools where they are: a false match costs that and nothing else. The list is not complete, and has no
 * German: the only German verbs that the parser knows ask for a removal.
 */
const REMOVAL_OUTCOME = new RegExp(`\\b(?:${[
  "bins?|binned|binning|dustbin|waste ?basket|rubbish|garbage|trash(?:ed)?|recycle|deleted|deletion|removed|removal|erased|discarded|gone|go(?:es)? away|disappear(?:s|ed)?|vanish(?:ed)?|withdrawn",
  "papeleras?|basura|basurero|eliminad[oa]s?|borrad[oa]s?|suprimid[oa]s?|dad[oa]s? de baja|desapare[cz]\\p{L}*", "paperer(?:a|es)|escombraries|brossa|esborra(?:t|ts|da|des)",
  "poubelle|corbeille|supprimee?s?|disparai\\p{L}*",
  "lixo|lixeiras?|apagad[oa]s?|removid[oa]s?|(?<!\\biva )excluid[oa]s?", "cestino|spazzatura|eliminat[aeio]?|spari(?:re|sca)", "papperskorg(?:en)?|soptunnan?|radera[dt]\\p{L}*|borttag\\p{L}*|forsv[iu]nn\\p{L}*",
  "(?:as|to|a|en|in|till|como|comme|com(?: a)?|come|som) (?:void|cancel|annul|anul|makuler)\\p{L}*",
].join("|")})(?!\\p{L})`, "u");
const COLLOQUIAL_VERBS: ReadonlySet<string> = new Set(["bin", "scrap", "ditch", "nuke", "axe", "zap", "cargate", "fulmina", "elimine", "anule"]);
const COLLOQUIAL = new RegExp(String.raw`(?<=^ *|[^a-z0-9 ] *|\b(?:and|then|please|pls|just|(?:want|need) to|you|us|y|e|luego|favor) )(?:${[...COLLOQUIAL_VERBS].join("|")})\b(?= (?:the|this|that|these|those|my|our|el|la|los|las|este|esta|ese|esa|mi|mis|su|sus)((?: [a-z0-9.]+){1,3}))`, "g");
/** Another request, in forms the verb families lack: "needs SENDING", "por ENVIAR", "maste SKICKAS", "HAS to go out". */
const OTHER_REQUEST = /^(?:send|envi|invia|skick|show|muestr|mostr|creat|cread|cria|crie|skap|status|estado|(?:needs|must|has|owed|should|necesita|precisa|debe|tiene|maste|ska)$)/;
const DETERMINER = String.raw`(?:the|this|that|these|those|my|our|all|old|a|an|el|la|los|las|este|esta|ese|esa|estos|estas|mi|mis|su|sus|un|una|al|a)`;
/** A person in a removal idiom: a name or an e-mail address ("saca a sergio.mora@example.es del equipo"). */
const PERSON = String.raw`[a-z][a-z0-9._%+-]*(?:@[a-z0-9-]+(?:\.[a-z0-9-]+)+)?`;
function markImplicitRemoval(s: string): { text: string; person: boolean } {
  let person = false;
  const personal = (w: string) => !NOT_A_PERSON.test(w) && !isDomainWord(w);
  // A word right after a determiner is no request ("bin the DUPLICATE expense").
  const requests = s.replace(/\b(?:the|this|that|my|our|el|la|los|las|mi) [a-z]+/g, " ").split(/[^a-z0-9]+/);
  const mark = requests.some((w) => OTHER_REQUEST.test(w) || (isVerbWord(w) && !isRemovalWord(w))) ? "" : ` ${REMOVAL_MARK}`;
  const text = s
    .replace(/\blet ([a-z]+) go\b/g, (m, w: string) => (mark && personal(w) ? ((person = true), `remove ${w}`) : m))
    .replace(/\bdespid(?:e|ir|ele|ela|elo|an) a ([a-z]+)\b/g, (m, w: string) => (personal(w) ? ((person = true), `eliminar a ${w}`) : m))
    .replace(/\becha(?:r|le|la|lo)? a ([a-z]+)\b/g, (m, w: string) => (personal(w) ? ((person = true), `echar a ${w}`) : m))
    .replace(new RegExp(String.raw`\bsac(?:a|ar|ad|ale|alo|ala) a (${PERSON})(?= del? (?:equipo|espacio|workspace|team)\b)`, "g"), (m, w: string) => (personal(w) ? ((person = true), `eliminar a ${w}`) : m))
    .replace(/\bsac(?:ala|alo|alos|alas|ale|ales|arla|arlo|arlos|arlas|arle|arles)(?= del? (?:equipo|espacio|workspace|team)\b)/g, () => ((person = true), "eliminar"))
    // "take jake@example.com off the team" (#385 review round 3): a person (a name or an address) taken off the team.
    .replace(new RegExp(String.raw`\b(?:tak(?:e|es|ing)|nimm) (${PERSON}) (?:off|aus)(?= (?:the |our |my |dem )?(?:team|workspace|account)\b)`, "g"), (m, w: string) => (personal(w) ? ((person = true), `remove ${w}`) : m))
    .replace(/\b(?:revok(?:e|es|ed|ing)|cut(?: off)?) (?:(?:the |all )?access (?:for|of|to|from) ([a-z]+)|([a-z]+) access)\b/g, (m, a?: string, b?: string) => (personal(a ?? b!) ? ((person = true), `remove ${a ?? b} access`) : m))
    // "revoke her workspace access" (#385 review round 3): the possessive names the person.
    .replace(/\brevok(?:e|es|ed|ing) (?:his|her|their) (?:workspace |team |account )?access\b/g, () => ((person = true), "remove access"))
    .replace(COLLOQUIAL, (m, rest: string) => (rest.trim().split(" ").some(isDomainWord) ? m + mark : m))
    // pt "tirar" removes only from the team or a record card ("tira o tiago do workspace", "tira o contacto dela da
    // ficha"); "tira a fatura do cliente" issues it (M4).
    .replace(/\btira (?=(?:o|a|os|as) [a-z0-9._%+@-]+(?: [a-z]+)? d[oa] (?:workspace|equipe|equipa|time|ficha)\b)/g, "elimina ")
    .replace(/(?<!\b(?:la|una|su|mi|de|esta|estan|estar|en|dado|dada|dados|dadas)\s)\bbaja(?= del? [a-z])/g, `baja${mark}`)
    .replace(/\b(limpia|limpiar|clean)((?: (?:up|out))?)(?=(?: (?:los|las|mis|todos|todas|the|my|all|old|viejos|viejas|antiguos|antiguas))* (?:borradores|drafts|[a-z]{3,}s)\b)/g, `$1$2${mark}`)
    .replace(/\b(purge|purga|discontinue|descatalogar|descataloga)\b/g, `$1${mark}`);
  return { text, person };
}

/**
 * A removal word right after a preposition is part of a name (#442): "envía la factura a Elimina Plagas", "show the
 * invoice from Wipe Clean Ltd", "la factura de Borra Manchas SL". After a preposition a verb can only be an infinitive
 * ("a eliminar", "de borrarla", "pour supprimer"), so a finite or imperative form there names a client, a vendor or a
 * company. English "to" and Swedish "att" are not in the list: "to delete" and "att radera" are infinitives in the form of
 * an imperative. A name goes on: the next word must be there and be no article, determiner or pronoun ("I need help for
 * delete the invoice" still asks), no record a removing tool removes ("help with delete invoice 42", "hjälp med radera
 * fakturan", "necesito ayuda con borra factura 7" still ask) and no id ("con borra F-2026-0153" still asks): an id right
 * after the verb is what the removal acts on. A number after that next word is not checked: it belongs to the name or
 * counts something ("a Quita Manchas 2026 SL", "a Elimina Plagas 3 facturas"). The word is dropped from the reading of the
 * request; main's order (`scored`) still reads it.
 */
const NAME_AFTER = new RegExp(String.raw`\b(?:a|al|ao|aos|para|pra|de|del|do|dos|da|das|di|du|des|con|com|amb|avec|en|em|in|per|por|pour|par|chez|sobre|desde|hasta|hacia|for|from|with|at|of|by|fran|hos|med|till|fur|von|bei|mit|an) +([a-z]+)(?= +([a-z0-9][\w-]*))`, "g");
const INFINITIVE = /(?:ar|er|ir|re|en)(?:l[oa]s?|les?|me|nos|se)?$/;
/** A record a removing tool removes (OBJECT_NOUNS), in any language the lexicons know: "invoice", "factura", "fakturan". */
function removableRecord(w: string): boolean {
  const s = singular(w);
  return [s, ...lookup(LEXICON, s, w, ...svIndefinite(w)), ...lookup(FOREIGN_LEXICON, s, w)].some((x) => OBJECT_NOUNS.has(singular(x)));
}
function removalInName(s: string): string {
  return s.replace(NAME_AFTER, (m, w: string, next: string) => (isRemovalWord(w) && !INFINITIVE.test(w)
    && !DETERMINERS.has(next) && !OBJECT_PRONOUNS.has(next) && !PRONOUNS.has(next)
    && !/\d/.test(next) && !removableRecord(next) ? m.slice(0, m.length - w.length) : m));
}

/**
 * Removing a PART of a document is an update of that document (#385 review round 1, F5/F6): "quita la linea de
 * envio del presupuesto", "remove the shipping line from the quote", "borra el cobro duplicado de la factura" edit
 * the quote / invoice; the deletion verb becomes an update verb when its object is a part noun followed by the
 * document it belongs to. "delete the payment" alone (no document) is untouched; so are parts with their own tool
 * ("la nota del cliente", "the client's contact").
 */
const PART_NOUN = String.raw`(?:lineas?|lines?|rad|raden|rader|raderna|descuentos?|discounts?|rabatt(?:en)?|adjuntos?|attachments?|bilagan?|pagos?|payments?|cobros?|charges?|betalning(?:en)?|irpf|iva|vat|moms(?:en)?|taxe?s?|impuestos?|telefono?s?|phones?|emails?|correos?|mail|direccion|address|domicilio|fechas?|dates?|descripcion|description|nombre|name|importe|amount|logo|precio|price|conceptos?|items?|articulos?|roles?|rol)`;
const PART_REMOVAL = new RegExp(String.raw`\b(ta bort|[a-z]+)((?: (?:the|a|an|this|that|el|la|los|las|un|una|lo|este|esta|mi|my|su|its|their|due|shipping|old|duplicate|duplicado|duplicada|wrong))*) (${PART_NOUN})\b(?=(?: [\w-]+){0,4} (?:of|from|on|in|de|del|en|pa|i|for|at|al|a)\b)`, "g");
/** Items or articles of a catalogue or inventory are its products, not parts of a document (#385 review round 2, N7). */
const CATALOG_ITEMS = /\b(items?|articulos?)\b(?=(?: [\w-]+){0,3} (?:catalog|catalogue|catalogo|inventory|inventario)\b)/g;
function partRemovalToUpdate(s: string): string {
  return s
    .replace(CATALOG_ITEMS, (m) => (m.startsWith("i") ? "products" : "productos"))
    .replace(PART_REMOVAL, (m, verb: string, mid: string, part: string) => (verb === "ta bort" || DELETE_WORDS.has(declitic(verb, DELETE_WORDS)) ? `update${mid} ${part}` : m));
}

/**
 * Negation by GOVERNED VERB (#385 review round 3). It runs on the words the user typed, before VOID_REWRITE.
 * - A negator governs the FIRST lexical word after it, over stopwords, auxiliaries, intensifiers, pronouns, adverbs
 *   and a CAUSATIVE ("don't make them delete"). A removal verb there is negated, and so is every
 *   removal verb coordinated with it ("don't delete, wipe or trash"). Any other word ends the scope ("no aceptaron las
 *   condiciones asi que borra el presupuesto").
 * - A POST_NEGATOR right after the verb ("radera inte"), or ending its chunk within four words ("losche die Rechnung
 *   nicht"), negates it; one followed by more words describes the object ("borra la factura nunca enviada").
 * A removal verb inside a relative clause that only describes a noun ("vendors I forgot to delete") is no request
 * either. These verbs are dropped before parsing. PROTECTED words are the object phrase of a KEEP verb (also returned as
 * `keep`) or of a negated removal verb; the tools that remove only them stay out of
 * the top 3, except that a keep phrase never protects the object a removal itself names ("keep the latest quote and
 * delete the older quotes").
 * Cost (review round 4, H1): at most 2 x TEXT_WINDOW tokens are analysed, in a fixed number of passes per negator, so
 * time does not grow with longer input.
 */
const NEGATORS: ReadonlySet<string> = new Set([
  "no", "not", "never", "nunca", "jamas", "jamais", "ni", "ne", "non", "nao", "nem", "nicht", "niemals", "kein", "keine", "keinen", "keiner",
  "inte", "aldrig", "inget", "inga", "ingen", "aucun", "aucune", "nessun", "nessuna", "nenhum", "nenhuma", "ningun", "ninguna", "ninguno", "mai",
  "sin", "without", "sans", "senza", "sem", "ohne", "statt", "anstatt", "utan", "evita", "evitar", "evite", "avoid", "avoiding",
  "nor", "neither", "varken", "weder", "nobody", "nadie",
]);
const POST_NEGATORS: ReadonlySet<string> = new Set(["aldrig", "inte", "inget", "nicht", "niemals", "mai", "jamais", "nunca", "never", "pas", "neither", "nothing", "none", "varken", "weder", "kein", "keine", "keinen", "keiner", "inga", "ingen", "nessun", "nessuna", "nada", "rien", "nichts", "niente", "ingenting"]);
const PRIVATIVE_PHRASES: ReadonlyArray<readonly string[]> = [
  ["en", "vez", "de"], ["en", "lugar", "de"], ["au", "lieu", "de"], ["invece", "di"], ["em", "vez", "de"], ["i", "stallet", "for"], ["instead", "of"], ["rather", "than"],
];
/** Dropped with a negated removal: they only emphasise it ("don't EVER delete", "nunca jamas"). */
const INTENSIFIERS: ReadonlySet<string> = new Set(["ever", "really", "under", "bajo", "auf", "hace", "vayas", "surtout", "jamas", "jamases", "nunca", "never", "aldrig", "niemals", "mai", "jamais", "hablar", "ocurra", "ocurrir", "falta", "need", "circumstances", "circumstance", "circunstancia", "circunstancias", "whatsoever", "concepto", "caso", "manera", "modo", "fall", "cas", "jeito", "omstandigheter", "repeat", "seriously", "pls", "porfa", "bitte", "pretexte", "motivo", "hipotese", "maneira", "maneres", "umstanden", "helst", "alguna", "alguno", "alguma", "algum", "alcuno", "alcuna"]);
/** Multi-word asides that only emphasise: their words never complete a negated clause, and go with it. */
const ASIDE = /\b(?:at any cost|by any means|for any reason|whatever happens|i beg you|te lo (?:ruego|pido)|de verdad|en serio|por nada del mundo|pase lo que pase|por favor)\b/g;
/** Auxiliaries, modals and volitionals: skipped on the way to the governed verb ("do not want you to delete"). */
const AUXILIARIES: ReadonlySet<string> = new Set([
  "do", "does", "did", "must", "should", "shall", "will", "would", "can", "could", "may", "might", "want", "wants", "dare", "be", "is", "are", "was", "were", "been", "being",
  "quiero", "quieres", "quiere", "queremos", "debes", "debe", "debo", "debemos", "puedes", "puede", "vaya", "vayan", "vas", "va", "ir", "tienes", "tiene", "tengas",
  "ska", "vill", "kan", "far", "bor", "sollst", "darfst", "musst", "will", "veux", "dois", "voglio", "devi", "quero", "deves", "vas", "vai", "vull", "pots", "has", "andare",
]);
/** Do-support: a segment that is only "do not" ("don't.") is waiting for the next one. */
const DO_SUPPORT: ReadonlySet<string> = new Set(["do", "does", "did", "must", "should"]);
/** Object pronouns complete a clause ("no LO necesito"), although they are stopwords. */
const OBJECT_PRONOUNS: ReadonlySet<string> = new Set(["lo", "la", "los", "las", "le", "les", "it", "them", "him", "her", "this", "that", "esto", "eso", "det", "den"]);
/** Clitics, subject pronouns and indefinite pronouns: never the governed verb ("no SE TE ocurra", "don't YOU dare"). */
const PRONOUNS: ReadonlySet<string> = new Set([
  "se", "te", "me", "nos", "os", "lo", "la", "le", "les", "los", "las", "l", "li", "ci", "vi", "ne", "en", "hi", "ho", "t", "m", "s", "o", "a", "as", "lhe", "lhes", "sig", "mig", "dig", "sich", "mir", "dir", "y",
  "you", "he", "she", "they", "i", "we", "anybody", "anyone", "somebody", "someone", "nobody", "tu", "vous", "du", "sie", "er", "ich", "lei", "voce", "jag", "vi", "ni", "han", "hon", "yo", "usted", "alguien", "nadie",
]);
/** Adverbs that sit between a negator and its verb ("don't EVEN", "no YA", "inte HELLER"); words in -ly/-mente are adverbs too. */
const ADVERBS: ReadonlySet<string> = new Set([
  "even", "ever", "yet", "still", "again", "anymore", "already", "too", "also", "ahora", "ya", "aun", "todavia", "siquiera", "tampoco", "mas", "bara", "heller", "ens", "nagonsin",
  "absolut", "verkligen", "blo", "bloss", "mal", "doch", "einfach", "wirklich", "irgendwie", "vraiment", "bien", "encore", "plus", "proprio", "mica", "mesmo", "agora", "gar", "pas", "jamas",
]);
/** Prepositions: the phrase they open ("on staff", "per sbaglio", "aus versehen") is skipped on the way to the verb. */
const PREPOSITIONS: ReadonlySet<string> = new Set([
  "on", "in", "at", "by", "under", "from", "with", "for", "about", "por", "per", "par", "bajo", "sous", "sota", "auf", "aus", "unter", "pa", "en", "em", "de", "del", "da", "dal", "du", "des", "con", "com", "avec", "mit", "med", "sur", "sobre",
]);
/** Articles and determiners inside a prepositional phrase ("under ANY circumstances", "de LOS jamases"). */
const DETERMINERS: ReadonlySet<string> = new Set([
  "the", "a", "an", "any", "some", "el", "la", "los", "las", "un", "una", "unos", "unas", "le", "les", "il", "lo", "gli", "o", "os", "as", "um", "uma", "den", "det", "der", "die", "das", "dem",
  "ein", "eine", "einen", "nagot", "nagon", "cap", "mi", "my", "su", "sus", "his", "her", "their", "our", "this", "that", "gar", "alguna", "alguno", "alguma", "algum", "alcuno", "alcuna",
]);
/** Volitionals: skipped on the way to the verb they introduce ("no quiero borrar"), unless they have their own object. */
const VOLITIONALS: ReadonlySet<string> = new Set(["need", "needs", "want", "wants", "like", "quiero", "quieres", "quiere", "queremos", "necesito", "necesitamos", "necesita", "vull", "voglio", "vorrei", "veux", "quero", "vill"]);
/** Disjunctions: they carry a negation to the next removal verb also over its object. */
const DISJUNCTIONS: ReadonlySet<string> = new Set(["or", "o", "u", "ou", "eller", "oder"]);
/** Words that keep a record ("keep the client", "manten la ficha", "behall kunden"): their object phrase is protected. */
const KEEP_VERBS: ReadonlySet<string> = new Set([
  "keep", "keeps", "retain", "preserve", "manten", "mantener", "mantenga", "mantengas", "conserva", "conservar", "conserve", "conservez", "garde", "gardez", "garder",
  "behall", "behalla", "behalt", "behalte", "behalten", "mantem", "mantenha", "manter", "mantingues", "mantingueu", "mantenir", "tieni", "mantieni", "lascia", "lass",
]);
/**
 * Removal verbs said negated or in a subordinate clause ("no BORRES el cliente", "nem APAGUES a ficha"): their negation
 * protects their object. None of them asks a removal.
 */
const NEGATED_FORMS: ReadonlySet<string> = new Set([
  "borres", "borre", "borren", "elimines", "elimine", "eliminen", "quites", "quite", "quiten", "suprimas", "suprima", "anules", "anule", "anulen",
  "canceles", "cancele", "cancelen", "esborris", "esborri", "esborrin", "eliminis", "elimini", "eliminin", "excluas", "removas", "apagues", "apague",
  "eliminare", "rimuovere", "cancelli", "supprimez", "loscht",
]);
/** Causative and control verbs: before a pronoun, "to" or "que" the negation reaches the verb they introduce (M1). */
const CAUSATIVES: ReadonlySet<string> = new Set([
  "make", "makes", "let", "lets", "get", "gets", "help", "helps", "send", "sends", "have", "has",
  "hacer", "hagas", "haga", "hagan", "haz", "dejar", "dejes", "deje", "dejen", "deja", "ayudar", "ayudes", "ayude", "ayuden", "ayuda",
]);
/**
 * Verbs of saying and asking (#442): the negation of one reaches the removal it reports, said right after it or after a
 * pronoun, "to" or "que", in the same clause ("i never said delete the invoice", "I didn't ask you to delete it", "yo nunca
 * dije borra la factura"). Past a comma it does not: "I didn't say that, delete the invoice" asks the deletion.
 */
const REPORTING: ReadonlySet<string> = new Set([
  "say", "says", "said", "tell", "tells", "told", "ask", "asks", "asked",
  "dije", "dijo", "dijimos", "dicho", "pedi", "pidio", "pedido", "disse", "dit", "detto", "sagt",
]);
/** Negators that also answer: opening a message before a comma or a full stop, they negate nothing ("no, borra la factura"). */
const INTERJECTIONS: ReadonlySet<string> = new Set(["no", "non", "nao"]);
/** Consecutive connectors: what follows them is a new request ("... so cancel it", "asi que borra", "sa radera"). */
const CONSECUTIVE: ReadonlySet<string> = new Set(["so", "then", "therefore", "anyway", "asi", "entonces", "pues", "sa", "darfor", "anda", "aixi", "llavors", "donc", "alors", "quindi", "entao", "portanto", "also", "deshalb", "daher"]);
/** Coordinators that carry a negation to the next removal verb ("don't delete OR void"). Negative ones (ni, nor) are negators. */
const COORDINATORS: ReadonlySet<string> = new Set(["or", "o", "u", "ou", "eller", "oder", "and", "y", "e", "i", "och", "und", "et"]);
/** Contrastive conjunctions open a new sentence segment ("pero" is also the folded Catalan "però"). */
const CONTRASTIVE: ReadonlySet<string> = new Set(["but", "pero", "sino", "men", "mais", "aber", "ma", "mas", "mutta", "sondern"]);
const CONJUNCTIONS: ReadonlySet<string> = new Set(["y", "e", "and", "pero", "but", "then", "luego", "och", "men", "sedan", "und", "aber", "dann", "et", "mais", "puis", "ma", "poi", "mas"]);
/** Words that open a relative or subordinate clause after a noun ("the invoices THAT", "vendors I ..."). */
const RELATIVE: ReadonlySet<string> = new Set([
  "que", "that", "which", "who", "whom", "whose", "som", "cuyo", "cuya", "quien", "quienes", "donde", "where", "dass", "qui", "che", "cui",
  "i", "we", "you", "they", "he", "she", "yo", "jag", "vi", "ich", "wir", "je", "nous", "io", "noi",
]);
/** Relative and purpose markers: a negator after one (following a noun or a removal verb) describes, it does not negate. */
const REL_PURPOSE: ReadonlySet<string> = new Set([
  "que", "that", "which", "who", "whom", "whose", "som", "qui", "che", "cui", "cuyo", "cuya", "donde", "where", "so", "para", "because", "porque", "weil", "parce", "perche", "dass", "der", "die", "das",
]);
let verbWordSet: ReadonlySet<string> | undefined;
/** A word that names a verb (a verb family word, not a noun/state word), clitics stripped. */
function isVerbWord(w: string): boolean {
  verbWordSet ??= new Set(VERB_FAMILIES.filter((f) => f.verb !== false).flatMap((f) => f.words));
  return verbWordSet.has(w) || verbWordSet.has(declitic(w)) || isRemovalWord(w);
}
function dropUnaskedRemoval(s: string): { text: string; protect: string[]; keep: string[] } {
  const toks: Array<{ w: string; at: number; end: number; seg: number; chunk: number; clause: number; comma: boolean }> = [];
  for (const m of s.matchAll(/[a-z0-9]+/g)) {
    if (toks.length === 2 * TEXT_WINDOW) break;
    toks.push({ w: m[0], at: m.index, end: m.index + m[0].length, seg: 0, chunk: 0, clause: 0, comma: false });
  }
  let seg = 0, chunk = 0, clause = 0;
  for (let i = 0; i < toks.length; i++) {
    const gap = s.slice(i === 0 ? 0 : toks[i - 1]!.end, toks[i]!.at).replace(/\.{2,}|\u2026/g, " ");
    const w = toks[i]!.w;
    // A gap always ends at the next token, so "." must be followed by a space to end a sentence ("4.20",
    // "sergio.mora@example.es" do not split).
    const segBreak = i > 0 && (/[.!?]\s|\n/.test(gap) || CONTRASTIVE.has(w));
    if (segBreak) seg++;
    if (segBreak || /[,;:]/.test(gap) || CONJUNCTIONS.has(w)) chunk++;
    if (/[,;:\u00a1\u00bf]|[.!?]\s/.test(gap) || CONJUNCTIONS.has(w)) clause++;
    Object.assign(toks[i]!, { seg, chunk, clause, comma: /[,;:]/.test(gap) });
  }
  const aside = new Set<number>();
  for (const m of s.matchAll(ASIDE)) toks.forEach((t, i) => { if (t.at >= m.index && t.end <= m.index + m[0].length) aside.add(i); });
  const negator = new Set<number>();
  toks.forEach((t, i) => {
    // "no, borra la factura": an opening "no" before a comma or a full stop answers; it negates nothing.
    const interjection = i === 0 && INTERJECTIONS.has(t.w) && toks[1] !== undefined && (toks[1].comma || toks[1].seg !== t.seg || /[-\u2013\u2014] /.test(s.slice(t.end, toks[1].at)));
    if (NEGATORS.has(t.w) && !interjection) negator.add(i);
    for (const p of PRIVATIVE_PHRASES) {
      if (p.every((w, k) => toks[i + k]?.w === w && toks[i + k]!.seg === t.seg)) p.forEach((_, k) => negator.add(i + k));
    }
  });
  const adverb = (w: string) => ADVERBS.has(w) || (w.length > 5 && /(?:ly|mente)$/.test(w));
  const removal = toks.map((t) => isRemovalWord(t.w) || VOID_REWRITE_VERBS.has(t.w) || NEGATED_FORMS.has(t.w));
  const known = toks.map((t) => isVerbWord(t.w) && !AUXILIARIES.has(t.w));
  const skip = toks.map((t, i) => STOPWORDS.has(t.w) || AUXILIARIES.has(t.w) || INTENSIFIERS.has(t.w) || NEGATORS.has(t.w) || negator.has(i)
    || PRONOUNS.has(t.w) || OBJECT_PRONOUNS.has(t.w) || aside.has(i) || adverb(t.w));
  const bareDo: boolean[] = [];
  toks.forEach((t, i) => {
    bareDo[t.seg] = (bareDo[t.seg] ?? true) && skip[i]!;
  });
  const lastPronoun: number[] = [];
  toks.forEach((t, i) => { lastPronoun[i] = OBJECT_PRONOUNS.has(t.w) ? i : lastPronoun[i - 1] ?? -1; });
  const hasDo: boolean[] = [];
  toks.forEach((t) => { if (DO_SUPPORT.has(t.w)) hasDo[t.seg] = true; });
  // German der/die/das are articles too: a relative marker only right after a comma ("den Kunden, der nicht zahlt").
  const marker = (m: number) => REL_PURPOSE.has(toks[m]!.w) && (!/^(?:der|die|das)$/.test(toks[m]!.w) || toks[m]!.comma);
  const negated = new Map<number, number>();
  const protect = new Set<number>();
  const keep = new Set<number>();
  // The object phrase after `from`: content words up to the next verb, connector, comma or break, over coordinators ("A NI B").
  const objectPhrase = (from: number, into: Set<number> = protect) => {
    for (let m = from + 1, n = 0; m < toks.length && n < 8; m++, n++) {
      const t = toks[m]!;
      if (t.seg === toks[from]!.seg && (/^(?:ni|nor|ne|nem|or|ou|eller|oder)$/.test(t.w) || (DISJUNCTIONS.has(t.w) && !t.comma))) continue; // pt ", o" is an article
      if (t.seg !== toks[from]!.seg || t.comma || CONSECUTIVE.has(t.w) || CONTRASTIVE.has(t.w) || known[m] || KEEP_VERBS.has(t.w) || negator.has(m)) break;
      if (!skip[m] && !PREPOSITIONS.has(t.w)) into.add(m);
    }
  };
  for (const i of negator) {
    const t = toks[i]!;
    // Pre-verbal: find the governed word. A negator that follows its own verb ("no pagaron NUNCA, anula la factura")
    // ends at the next comma, like a post-posed wide negator.
    const postPosed = i > 0 && toks[i - 1]!.chunk === t.chunk && !skip[i - 1];
    let j = i + 1;
    let reported = false;
    while (j < toks.length) {
      const x = toks[j]!;
      if (reported && x.comma) { j = toks.length; break; } // "I didn't say that, delete the invoice" is a request
      if (x.comma && (postPosed || (removal[j] && /(?:al[oa]s?|(?:rr|it|in|ul|ell?)a(?:me)?)$/.test(x.w)))) { j = toks.length; break; } // "ya no hace falta, BORRALA / BORRA la factura" is a new request
      // Across a sentence break only from a bare negated do-auxiliary ("don't. delete.").
      if (x.seg !== t.seg && !(bareDo[t.seg] && hasDo[t.seg])) { j = toks.length; break; }
      if (CONTRASTIVE.has(x.w) && x.seg !== t.seg) { j = toks.length; break; }
      if (removal[j]) break;
      // "don't make THEM delete", "don't send them TO delete", "no hagas QUE borre": the negation reaches the caused verb.
      const next = toks[j + 1]?.w ?? "";
      if (CAUSATIVES.has(x.w) && (PRONOUNS.has(next) || OBJECT_PRONOUNS.has(next) || next === "to" || next === "que")) { j++; continue; }
      // "i never SAID delete the invoice", "didn't ASK you to delete it": the negation reaches the removal it reports.
      if (REPORTING.has(x.w) && (removal[j + 1] || PRONOUNS.has(next) || OBJECT_PRONOUNS.has(next) || next === "to" || next === "que")) { reported = true; j++; continue; }
      if (known[j]) break;
      // "no LO necesito, borra el presupuesto": a volitional with its own object pronoun, then a comma, is the verb; so
      // is one with its object pronoun after it and no "to" ("dont need IT anymore delete the quote"; not "don't want
      // them TO delete").
      if (VOLITIONALS.has(x.w) && (((toks[j + 1] === undefined || toks[j + 1]!.comma || toks[j + 1]!.seg !== t.seg || (removal[j + 1] && !/r(?:l[oa]s?|e)?$/.test(toks[j + 1]!.w)))
        && lastPronoun[j - 1]! > i)
        || (OBJECT_PRONOUNS.has(toks[j + 1]?.w ?? "") && toks[j + 2]?.w !== "to"))) break;
      if (skip[j]) { j++; continue; }
      break;
    }
    if (j >= toks.length) continue;
    const governed = toks[j]!;
    if (!removal[j]) {
      if (known[j] || VOLITIONALS.has(governed.w)) continue;
      // A noun, or a verb the lexicon maps to one ("we don't SELL this product"), protects nothing.
      if (isDomainWord(governed.w)) continue;
      continue;
    }
    if (!negated.has(j)) negated.set(j, i);
    let last = j;
    // Removal verbs coordinated with it inherit the negation ("don't delete, wipe or trash", "no la borres o la anules").
    // A conjunction or a comma links the next verb only right after this one; a disjunction also over its object
    // ("don't delete the invoice or void it").
    for (let m = j + 1; m < toks.length && toks[m]!.seg === t.seg;) {
      while (m < toks.length && (PRONOUNS.has(toks[m]!.w) || adverb(toks[m]!.w)) && !COORDINATORS.has(toks[m]!.w)) m++;
      if (m >= toks.length || toks[m]!.seg !== t.seg) break;
      let link = -1;
      if (COORDINATORS.has(toks[m]!.w)) link = m + 1;
      else if (toks[m]!.comma) link = m;
      else {
        for (let k = m; k < toks.length && k < m + 6 && toks[k]!.seg === t.seg && !toks[k]!.comma && !known[k] && !negator.has(k); k++) {
          if (DISJUNCTIONS.has(toks[k]!.w)) { link = k + 1; break; }
        }
      }
      if (link < 0) break;
      let v = link;
      while (v < toks.length && !removal[v] && PRONOUNS.has(toks[v]!.w)) v++;
      if (v < toks.length && toks[v]!.seg === t.seg && removal[v]) { if (!negated.has(v)) negated.set(v, i); last = v; m = v + 1; } else break;
    }
    objectPhrase(last);
  }
  // Keep verbs protect their object phrase.
  toks.forEach((t, i) => { if (KEEP_VERBS.has(t.w)) objectPhrase(i, keep); });
  const drop = new Set<number>();
  toks.forEach((t, v) => {
    if (!removal[v]) return;
    let after = -1;
    if (!negated.has(v)) {
      for (let i = v + 1; i <= v + 4 && toks[i] !== undefined && toks[i]!.chunk === t.chunk; i++) {
        if (marker(i)) break;
        // Right after the verb, or ending its chunk; one followed by more words describes the object ("nunca enviada").
        if (POST_NEGATORS.has(toks[i]!.w) || (i === v + 1 && toks[i]!.w === "no")) { if (i === v + 1 || toks[i + 1]?.chunk !== t.chunk || INTENSIFIERS.has(toks[i + 1]!.w)) after = i; break; }
      }
    }
    // A relative clause: a marker after a content noun, before the verb ("vendors I forgot to delete").
    const same = (i: number) => toks[i] !== undefined && toks[i]!.clause === t.clause;
    let relative = false;
    for (let m = v - 1; m > 0 && same(m); m--) {
      const prev = toks[m - 1]!;
      // "asi QUE borra", "so THAT": a consecutive connector, not a relative clause.
      if (RELATIVE.has(toks[m]!.w) && same(m - 1) && !STOPWORDS.has(prev.w) && !NEGATORS.has(prev.w) && !CONSECUTIVE.has(prev.w) && !FAMILY_WORDS.has(declitic(prev.w)) && !/^\d/.test(prev.w)) { relative = true; break; }
    }
    if (!negated.has(v) && after < 0 && !relative) return;
    drop.add(v);
    if (after >= 0) {
      // "radera inte fakturan", "losche die Rechnung nicht": the object on either side of the negator is protected.
      for (let i = v + 1; i < after; i++) if (!skip[i]) protect.add(i);
      objectPhrase(after);
    }
    // Only the verb goes: the negator and its intensifiers stay plain search words, as on main (dropping them
    // shortened result lists: "never delete the supplier, update their phone").
  });
  const words = (set: Set<number>) => [...set].filter((i) => !drop.has(i)).sort((a, b) => a - b).map((i) => toks[i]!.w);
  const protectWords = words(new Set([...protect, ...keep]));
  const keepWords = words(keep);
  if (drop.size === 0) return { text: s, protect: protectWords, keep: keepWords };
  let out = "";
  let from = 0;
  toks.forEach((t, i) => { if (drop.has(i)) { out += `${s.slice(from, t.at)} `; from = t.end; } });
  return { text: out + s.slice(from), protect: protectWords, keep: keepWords };
}
/**
 * "la ficha del cliente" is the client's record card, not the verb "fichar" (clock in) (#385 review round 2, class b).
 * After a determiner or before "de/del" the word is the noun: it is dropped, and "la ficha de Acme" (a name, not a
 * domain noun) reads as the client's card. "ficha la entrada", "ficha a las 9" stay the verb.
 */
function cardNoun(s: string): string {
  return s
    .replace(/\bfichas? (de|del) (?:(la|el|los|las|mi|su|sus|mis) )?(?!(?:nuevo|nueva|inmediato|momento|golpe)\b)([a-z]+)/g, (_m, de: string, art: string | undefined, w: string) =>
      (isDomainWord(w) ? `${de} ${art ? `${art} ` : ""}${w}` : `cliente ${de} ${art ? `${art} ` : ""}${w}`))
    .replace(/\b(la|las|una|unas|su|sus|mi|mis|tu|tus|esta|esa|estas|esas|nueva|cada) fichas?\b/g, "$1");
}
/** Name tokens that say which access a privilege_change tool changes ("update_team_member_role"). */
const ACCESS_TOKENS: ReadonlySet<string> = new Set(["role", "permission", "access"]);
/** The query asks about access, roles or permissions (#385 F8): read from what the user typed. */
const ACCESS_WORDS = /\b(?:access\w*|acceso\w*|roles?|rol|roll(?:er|en)?|permission\w*|permiso\w*|invit\w*|admin\w*|editor\w*|viewer\w*|lector\w*|behorighet\w*|atkomst\w*|bjud\w*|read[- ]only|solo lectura|(?:able to|can only|only) (?:view|see|edit)|(?:pueda|puede|pueden|solo) (?:ver|editar))\b/;
/**
 * Adding someone to the team in plain words is an access grant (#385 review round 2, N4): "add Laura to the team",
 * "anade a Laura al equipo", "add a new user", "new team member Laura".
 */
const TEAM_NOUN = String.raw`(?:team|equipo|teamet|equipe|workspace|espacio)`;
const MEMBER_NOUN = String.raw`(?:users?|usuari[oa]s?|members?|miembros?|medlem(?:mar)?|membres?|mitglied(?:er)?)`;
const ADD_VERB = String.raw`(?:add|adds|adding|anade|anadir|anadele|agrega|agregar|lagg till|ajoute|ajouter|hinzufugen)`;
const ACCESS_GRANT = new RegExp(String.raw`\b${ADD_VERB}\b(?: [a-z]+){0,3} (?:to|al|a|en|i|in|into|dans|zum|zu) (?:the |el |la |mi |my |our |nuestro |l )?(?:${TEAM_NOUN}|${MEMBER_NOUN})\b|\b${ADD_VERB}\b(?: (?:a|an|un|una|another|otro|otra|new|nuevo|nueva|en|ny|nytt))* (?:team )?${MEMBER_NOUN}\b|\b(?:new|nuev[oa]s?|ny|nya) (?:team )?(?:members?|miembros?|users?|usuari[oa]s?|medlem(?:mar)?)\b|\b(?:new|nuevo) (?:${TEAM_NOUN}) (?:member|miembro)\b`);
/**
 * Access requests whose verb no family knows (#385): "promote Ana to admin", "rendi Ana admin", "canvia el rol de l'Ana",
 * "give Marta access", "send Lucia an invitation", "lade Lucia ins Team ein". They only stop the tool from being held
 * back: the envelope still keeps it at main's place or lower, also when the shape misleads ("lunch Ana admin").
 */
const ROLE_NAME = /^(?:admin\w*|editor\w*|viewer\w*|lector\w*)$/;
const DEFINITE: ReadonlySet<string> = new Set(["the", "el", "la", "los", "las", "lo", "il", "le", "les", "der", "die", "das", "del", "al", "dell", "mi", "my", "our", "your", "su"]);
/** Words before a role that do not assign it: "sort BY editor", "coffee WITH admin", "a VIDEO editor". */
const NOT_ASSIGNED: ReadonlySet<string> = new Set([
  "by", "with", "for", "from", "per", "por", "con", "com", "avec", "mit", "med", "amb", "and", "y", "e", "och", "und", "et",
  "video", "photo", "foto", "text", "texto", "copy", "content", "image", "code", "film",
]);
const ROLE_CHANGE = /^(?!(?:export|print|explain|describe|compare|copy|exporta|imprime|explica|describe|compara|copia)\b)([a-z]+) (?:(?:el|la|le|il|o|a|els|les|the|die|his|her|su|sus) )?(?:rol(?:es|s|e)?|ruolo|rolle|roll(?:en)?|funcao|permis\w*|permission\w*|permes\w*) (?:de|di|da|do|del|du|d'|von|of|for|per|para|pour|a)\b/;
const ACCESS_GIVEN = /\b(?:give|grant|concede|dar|dale|da|dona|donne[rz]?|gib|dai|ge) (?!(?:me|us|mig|oss|nos|mi|moi|mir|uns)\b)(?:[a-z][\w.'-]* ){1,4}(?:access|acceso|acces|accesso|acesso|zugriff|zugang|atkomst)\b(?! (?:code|card|key|log|token)s?\b)/;
const INVITATION = /\b(?:invitation|invitacion|invitacio|invito|einladung|inbjudan|convite)\b/;
const FOREIGN_ADD = new RegExp(String.raw`^(?:aggiungi|aggiungere|afegeix|adiciona|fuge|lade) (?!(?:il|lo|gli|le|una?|uno|den|die|das|der|eine?n?|os?|as|uma?|els|les)\b)(?!(?:la|a) (?:spesa|fattura|despesa|fatura|factura)\b)(?:[a-z][\w.'-]* ){1,4}(?:al|nel|ins|zum|ao|a la|a|all') ?(?:${TEAM_NOUN}|equipa|equip)\b`);
/** A credit, debit or delivery note is its own object (#385 review round 2, N5): never a client note. */
const COMPOUND_NOTE = /\b(?:credit|debit|delivery|kredit) notes?\b|\bnotas? de (?:credito|debito|entrega|abono|cargo)\b|\babonos?\b|\balbaran(?:es)?\b|\bkreditnota\w*|\bfoljesedel\w*/;
/** What the user typed asks to correct or rectify (not merely to void): read from the query before any rewrite. */
const CORRECTION_EVIDENCE = /\b(?:rectific\w*|correg\w*|corrig\w*|correct\w*|fix|fixes|fixing|amend\w*|arregl\w*|ratta|rattelse|korriger\w*|abon[ao]r?|credit|kreditera|kreditfaktura\w*|kreditnota\w*|error\w*|erroneo\w*|erronea\w*|equivoc\w*|equivoq\w*|incorrect\w*|wrong|mistakes?|fel|felaktig\w*|refund\w*|reembols\w*|devolver|devuelve)\b/;
/** Phrases whose meaning is not their words: normalised to one verb before parsing. */
const PHRASES: ReadonlyArray<[RegExp, string]> = [
  [/\b(?:dar?|dame|dale|danos)\b de alta\b/g, "crear"],
  [/\bla palma\b/g, "lapalma"],
  [/\bel hierro\b/g, "elhierro"],
  [/\b(?:dar?|dame|dale|danos)\b de baja\b/g, "eliminar"],
  [/\bdar por (?:cobrad[oa]s?|pagad[oa]s?)\b/g, "marcar pagada"],
  [/\bset up\b/g, "create"],
  [/\bgive (?:the )?money back\b/g, "refund"],
  [/\bkick(?:ed)? out\b/g, "kick"],
  // Idioms for removing something (a removal must be asked for before a removing tool is offered first).
  [/\b(?:get|got|getting) rid of\b/g, "remove"],
  [/\bdeshaz(?:te|me|nos)? de\b/g, "eliminar"],
  [/\bpunch (in|out)\b/g, "clock $1"],
  [/\bdias? libres?\b/g, "ausencia"],
  [/\btime off\b/g, "leave"],
];
/** Phrases of the #385 intent layer, applied after the others; main's order (`scored`) skips them. */
const INTENT_PHRASES: ReadonlyArray<readonly [RegExp, string, boolean?]> = [
  [/\b(?:facturas?|facturacion|cuotas?) mensual(?:es)?\b/g, "factura recurrente"],
  // "kick Pedro out of the team" (en-163): one word may sit between the verb and its particle.
  [/\bkick(?:ed)? \w+ out\b/g, "kick"],
  // "fire Ana from the team" (en-162, I5); never "Fire Safety invoice from March".
  [/\bfire(?:d)? ((?:\w+ ){1,2})from(?= (?:the |our |my )?(?:team|workspace|company)\b)/g, "remove $1from"],
  // "take her off the workspace" (en-171): taking a person off is removing them.
  [/\btake (?:him|her|them) off\b/g, "remove"],
  [/\bnothing but\b/g, "only"],
  // "wipe out the time entry" (#385 review round 2, class c): the particle is not the object. Only before a determiner
  // and an object (review round 4).
  [new RegExp(String.raw`\bwip(?:e|ed|ing) out(?= ${DETERMINER} [a-z]{3,})`, "g"), "wipe"],
  // #394 review round 4, H5: "echarle un vistazo a la factura" and "quitame una duda sobre el IVA" remove nothing.
  [/\bech(?:a|ar|e|ad)(?:le|les|me|nos|te)? (?:un |una )?(?:vistazo|ojo|ojito|ojeada)\b/g, "ver"],
  [/\bquit(?:a|ar|e|ad)(?:me|te|le|les|nos)? (?:una |la |esa |las |unas |mis |tus )?dudas?\b/g, "ver"],
  // A "nota fiscal" is an invoice (pt/BR), never a client note (#394 review round 3, M4).
  [/\bnotas? fisca(?:l|is|les)\b/g, "factura"],
  // #385 review round 1: "days off" is leave; the days or holidays someone "ha pedido" (requested) are a leave request.
  [/\bdays? off\b/g, "leave"],
  [/\b(?:los |las )?(?:dias?|vacaciones|ausencias?) que (?:me |nos |le |les )?(?:ha|han|has|he|hemos) (?:pedido|solicitado)\b/g, "ausencia"],
  // A recurring invoice is the template the invoices are generated from (#385 review round 3).
  [/\bplantillas? (?:de (?:la |una )?facturas? )?(recurrent(?:e|es|s)?|periodicas?)\b/g, "factura $1"],
  // A time entry is one noun: "entrada" alone reads as clock-in (es-161 "elimina la entrada de tiempo").
  [/\bentradas? de (tiempo|horas?)\b/g, "time entry entrada $1"],
  // #385 review round 3: "registro de horas" is a time entry too.
  [/\bregist(?:r)?os? de (?:tiempo|horas?)\b/g, "time entry"],
];
/** Verbs and nouns the #385 intent layer added to the lexicons: main's order (`scored`) does not know them. */
const INTENT_WORDS: ReadonlySet<string> = new Set([
  "accept", "acepta", "aceptar", "annullera", "anul", "cancella", "cancellare", "deactivate", "desactiva", "desactivar", "deten", "disable", "entferne", "entfernen", "equivocada", "equivocado",
  "erronea", "erroneo", "esborra", "esborrar", "exclua", "exclui", "fel", "felaktig", "felaktigt", "incorrect", "incorrecta", "incorrecto", "losche", "loschen", "makulera", "mal", "mistake", "remova",
  "supprime", "supprimer", "togli", "wrong",
  "bestreta", "comentario", "anotacion", "observacion", "remark", "comment", "apunte", "apostilla", "memo", "annotation", "observacio", "notiz", "pedido", "recurrent",
]);
/** The families as main has them: no INTENT_WORDS, and pausing or resuming implies no update. */
const MAIN_FAMILIES = VERB_FAMILIES.map((f) => ({ ...f, words: f.words.filter((w) => !INTENT_WORDS.has(w)), secondary: f.primary.some((v) => v === "pause" || v === "resume") ? [] : f.secondary }));
const FIELD_BONUS = 1;
const VERB_BONUS = 4;
const TOKEN_BONUS = 8;

/** Words that only qualify a noun ("the OLD product", "la ULTIMA factura"): a query of nouns and these is a bare noun phrase. */
const NOUN_MODIFIERS: ReadonlySet<string> = new Set([
  "old", "older", "latest", "last", "recent", "viejo", "vieja", "viejos", "viejas", "antiguo", "antigua", "antiguos", "antiguas", "ultimo", "ultima",
  "ultimos", "ultimas", "reciente", "gamla", "gammal", "gamle", "senaste", "alt", "alte", "alten", "alter", "altes", "letzte", "vieux", "vieille",
  "vieilles", "dernier", "derniere", "antigo", "antiga", "antigos", "antigas", "vecchio", "vecchia", "vecchi", "vecchie", "vell", "vella", "vells",
  "velles", "darrer", "darrera", "ultim",
  // The other instances of an object ("the other contacts", "las demas facturas"): review round 4, M3d.
  "other", "others", "demas", "otro", "otra", "otros", "otras", "altres", "outros", "outras", "andra", "ovriga",
  "autre", "autres", "altro", "altra", "altri", "altre", "unit", "units",
]);
/**
 * Subject pronouns, subordinators, determiners and copulas: a verb word right after one is not an imperative ("before I
 * add", "cuando lo pagues", "the invoice is a duplicate").
 */
const SUBORDINATE: ReadonlySet<string> = new Set([
  "a", "an", "the", "un", "una", "el", "la", "los", "las", "is", "are", "was", "es", "son", "era", "esta", "estan", "ar", "ist",
  "i", "we", "you", "he", "she", "they", "it", "yo", "tu", "nosotros", "ellos", "jag", "vi", "du", "han", "hon", "de", "ich", "wir", "je", "nous", "io", "noi", "eu", "nos",
  "before", "after", "when", "if", "once", "until", "unless", "because", "since", "while", "que", "cuando", "si", "antes", "despues", "porque", "mientras", "hasta", "innan", "nar", "om", "efter",
]);
/** Of SUBORDINATE, the words that only bind the next word ("is A duplicate"), not the one after ("un euro aplicale"). */
const NOUN_BEFORE: ReadonlySet<string> = new Set(["a", "an", "the", "un", "una", "el", "la", "los", "las"]);

/** Act verbs that may head a later clause: they charge or answer, they never remove or file anything. */
const LATER_ACTS: ReadonlySet<string> = new Set(["apply", "refund", "reject"]);
/** Interrogative openers (folded, ES+EN+SV). "how do I ..." / "como ..." are not here: they ask for the way to act. */
const QUESTION_START = /^(?:what|which|who|whom|whose|how (?:much|many)|cuanto|cuanta|cuantos|cuantas|que|cual|cuales|quien|quienes|donde|where|when|cuando|vad|vilka|vilken|vilket|vem|var|nar|hur (?:manga|mycket))\b/;

/** A removal verb with an attached object clitic: fused ("borralo", "eliminala") or hyphenated/elided ("esborra-la", "elimina-o", "elimina'l"). */
const CLITIC_REMOVAL = new RegExp(String.raw`\b((?:${[...new Set(VERB_FAMILIES.filter((f) => f.kind === "act" && f.primary.some((v) => ["delete", "cancel"].includes(v))).flatMap((f) => f.words))].join("|")})(?:lo|la|los|las|le|les|-la|-lo|-le|-les|-los|-o|-a|-os|-as|-ho|'l|'ls|'n))(?![\w'-])`, "g");
/** "cancella" is a verb of its own, not "cancel" + "la"; a clitic on a removal verb follows a Romance verb form, which
 *  ends in a vowel or "r" ("borralo", "borrarlo"): "cancello" (it. a gate) is not "cancel" + "lo" (review round 4). */
const romanceStem = (stem: string) => /[aeiour]$/.test(stem);
const CLITIC = /[-']?(los|las|les|lo|la|le|ho|ls|os|as|o|a|l|n)$/;
/** The clitic of the first removal verb that carries one ("borrala": "la"), if any. */
const removalClitic = (s: string) => [...s.matchAll(CLITIC_REMOVAL)].map((m) => m[1]!).filter((w) => !FAMILY_WORDS.has(w) && romanceStem(w.replace(CLITIC, ""))).map((w) => CLITIC.exec(w)![1]!)[0];
/** Clitic imperatives ("anulame", "muestrame") reduce to the family word. */
function declitic(w: string, familyWords: ReadonlySet<string> = FAMILY_WORDS, intent = true): string {
  if (familyWords.has(w) || w === "cancellate") return w; // it. "cancelled", not "cancella" + "te"
  const m = /(?:nos|les|los|las|me|te|le|lo|la|se)$/.exec(w);
  if (m && w.length > m[0].length + 2) {
    const stem = w.slice(0, -m[0].length);
    if (familyWords.has(stem) && (!intent || romanceStem(stem) || !(DELETE_WORDS.has(stem) || VOID_WORDS.has(stem)))) return stem;
  }
  return w;
}

/* ------------------------------------------------------------------ */
/*  Noun lexicon: ES query words -> tool-name tokens                   */
/* ------------------------------------------------------------------ */

const LEXICON: Readonly<Record<string, readonly string[]>> = table<readonly string[]>({
  factura: ["invoice"], gasto: ["expense"], cliente: ["client"], presupuesto: ["quote"], proveedor: ["vendor"], producto: ["product"],
  deposito: ["deposit"], anticipo: ["deposit"], bestreta: ["deposit"], venta: ["sale"], movimiento: ["transaction"], banco: ["bank"], bancario: ["bank"], cuenta: ["account"],
  ausencia: ["leave"], vacacion: ["leave"], vacaciones: ["leave"], equipo: ["team"], miembro: ["member"], hora: ["time"], tiempo: ["time"], fichaje: ["time", "entry", "attendance"],
  nota: ["note"], contacto: ["contact"],
  // #385 review rounds 3 and 4: the other words for a client note (ES/EN/CA/DE).
  comentario: ["note"], anotacion: ["note"], observacion: ["note"], remark: ["note"], comment: ["note"],
  apunte: ["note"], apostilla: ["note"], memo: ["note"], annotation: ["note"], observacio: ["note"], notiz: ["note"], recurrente: ["recurring"], periodo: ["period"], cierre: ["close"], reserva: ["reservation"],
  nomina: ["payroll"], permiso: ["permission"], credito: ["credit"], rectificativa: ["credit"], recargo: ["late", "fee"], mora: ["late"], demora: ["late"], interes: ["late", "fee"],
  extra: ["overtime"], salida: ["out"], entrada: ["in"], plantilla: ["template"], regla: ["rule"], asiento: ["entry"], dominio: ["domain"],
  cocina: ["kitchen"], comanda: ["kitchen", "ticket"], anomalia: ["anomaly"], resumen: ["summary"], mensual: ["monthly"], trimestral: ["quarterly"], impuesto: ["tax"],
  negocio: ["business"], contexto: ["context"], busqueda: ["search"], enlace: ["link"], serie: ["series"], compra: ["purchase"],
  orden: ["order"], reembolso: ["refund"], devolucion: ["refund"], webhook: ["webhook"], terminal: ["terminal"], propiedad: ["property"],
  empleado: ["employee"], horas: ["time"], tarea: ["task"], ahora: ["now"], electronica: ["einvoice"], electronico: ["einvoice"], estado: ["status"],
  fraccionado: ["estimated"], pago: ["payment"], pagada: ["paid"], pagado: ["paid"], cobrada: ["paid"], cobrado: ["paid"], pagaron: ["paid"], rol: ["role"],
  customer: ["client"], supplier: ["vendor"], accountant: ["member", "team"], contador: ["member", "team"], colleague: ["member", "team"], teammate: ["member", "team"], companero: ["member", "team"],
  vacation: ["leave"], hours: ["time"], hour: ["time"], holiday: ["leave"], pto: ["leave"], booking: ["reservation"], spend: ["expense"], spent: ["expense"], gastar: ["expense"], everything: ["global"], todo: ["global"], user: ["member"], workspace: ["team"], ejercicio: ["period"], contable: ["accounting"],
  // Swedish (sv) domain nouns
  fakturor: ["invoice"], offert: ["quote"], offerter: ["quote"], utgift: ["expense"], utgifter: ["expense"], kvitto: ["expense"], kvitton: ["expense"],
  kund: ["client"], kunder: ["client"], leverantor: ["vendor"], leverantorer: ["vendor"], produkt: ["product"], produkter: ["product"], tjanst: ["product"], tjanster: ["product"],
  bankkonto: ["bank"], bankkonton: ["bank"], transaktion: ["transaction"], transaktioner: ["transaction"], moms: ["tax", "iva", "vat"], skatt: ["tax"], skatter: ["tax"],
  aterkommande: ["recurring"], tid: ["time"], timmar: ["time"], medlem: ["member"], medlemmar: ["member"], anteckning: ["note"], anteckningar: ["note"], kontakt: ["contact"], kontakter: ["contact"],
  manad: ["monthly"], kvartal: ["quarterly"], sammanfattning: ["summary"], bokforing: ["accounting"], kassaflode: ["summary"],
  // Definite/compound forms (sv) and the tax quarter (es/en/sv), #331.
  betald: ["paid"], betalda: ["paid"], fakturan: ["invoice"], fakturorna: ["invoice"], fakturautkast: ["invoice", "draft"], fakturautkastet: ["invoice", "draft"],
  kvartalet: ["quarterly"], momsen: ["tax", "iva", "vat"], momsdeklaration: ["tax", "quarterly"],
  trimestre: ["quarterly"], quarter: ["quarterly"], borrador: ["draft"], utkast: ["draft"],
  // #385: a purchase order ("pedido de compra", es-131, es-038) is an order; "compra" alone stays a purchase/expense.
  pedido: ["order"],
});
/**
 * #385 reported-only languages: invoice and quote (fr/pt/it/ca possessor entries fr-009, pt-009, it-009, ca-011).
 * Italian "preventivo" is left out: in Spanish it means "preventive". Tried after LEXICON.
 */
const FOREIGN_LEXICON: Readonly<Record<string, readonly string[]>> = table<readonly string[]>({
  facture: ["invoice"], fatura: ["invoice"], fattura: ["invoice"], fatture: ["invoice"], devis: ["quote"], orcamento: ["quote"], pressupost: ["quote"],
  // #394 review round 4 (it-032, c394-149): the Italian quote and recurring invoice.
  preventivo: ["quote"], ricorrente: ["recurring"],
});

/**
 * The user lexicon (see UserLexicon). Entries are DOMAIN knowledge, not queries:
 * what a supplier bill, a cobro or "me deben" mean in this API. Grow it from
 * evidence; the gates (not this file) say whether it helped.
 */
/**
 * Voiding/cancelling an issued invoice leads with the reversible credit-note DRAFT; the cancel path (delete_invoice
 * cancels a sent invoice) stays among the first answers through the kept "anular". parseQuery applies it AFTER the
 * negation analysis (#394 review round 3, H4), so "don't cancel the invoice" negates "cancel" itself, not the
 * "rectificar" of the rewrite.
 */
/** The verbs VOID_REWRITE reads; dropUnaskedRemoval treats them as removal verbs, so a negated "reverse"/"undo" goes too. */
const VOID_REWRITE_VERBS: ReadonlySet<string> = new Set(["anular", "anula", "anulame", "anulala", "anularla", "cancel", "cancelar", "cancela", "cancelala", "void", "reverse", "undo", "makulera", "annullera"]);
const VOID_REWRITE: readonly [RegExp, string, boolean] = [new RegExp(String.raw`\b(?:${[...VOID_REWRITE_VERBS].join("|")})\b(?=(?: [\w'\u2019-]+){0,4} (?:facturas?|invoices?|faktura|fakturan|fakturor|fakturorna)\b)(?!(?: [\w,;:.'\u2019-]+){0,7} (?:borrador(?:es)?|drafts?|utkast|fakturautkast|recurrentes?|recurring|aterkommande|periodicas?|mensual(?:es)?|monthly))`, "g"), "rectificar anular", true];
/** "draft the invoice", "prepara un presupuesto": drafting a document, unless "draft" comes after one of `after`. */
const drafting = (after: string, notNoun = "") => new RegExp(String.raw`\b(?:prepar(?:a|ame|ar|e)|(?<!\b(?:${after})\b[^.;!?]*)${notNoun}draft|draw up|put together|write up|redacta|redactame|redactar|elabora|elaborar|monta|montame|arma|armame)\b(?=(?: \w+){0,3} (?:invoice|factura|quote|estimate|proposal|presupuesto|propuesta|oferta|credit note|abono)\b)`, "g");
const invoiceError = (unless: string) => new RegExp(String.raw`^(?=.*\b(?:facturas?|invoices?|faktura|fakturan|fakturor)\b)(?=.*\b(?:error|errores|mal|erroneas?|erroneos?|equivoque|equivocamos|equivocad[oa]s?|incorrect[oa]s?|incorrect|wrong|mistakes?|fel|felaktig[at]?)\b)${unless}(.*)$`);
const chargeFee = (more: string) => new RegExp(String.raw`\b(?:cobrar|cobra|charge|aplicar|aplica|apply|anadir|anade|add|poner|pon${more})\b(?=(?: \w+){0,2} (?:recargos?|late fees?|intereses? de demora)\b)`, "g");
export const USER_LEXICON: UserLexicon = {
  synonyms: table({
    // A receipt/ticket/bill someone hands you is a cost: there is no receipt tool, the record is an expense.
    recibo: ["expense"], receipt: ["expense"], comprobante: ["expense"], ticket: ["expense"],
    // What the client record holds, in the words people use for it.
    direccion: ["address"], domicilio: ["address"], correo: ["email"], telefono: ["phone"], movil: ["phone"], celular: ["phone"],
    nif: ["taxid"], cif: ["taxid"], dni: ["taxid"],
    // Money in/out of the bank.
    cargo: ["transaction"], ingreso: ["transaction"], movement: ["transaction"],
    // "billing" is the act of invoicing.
    billing: ["invoice"], facturacion: ["invoice"],
    suscripcion: ["recurring"], subscription: ["recurring"], recurrent: ["recurring"], periodica: ["recurring"], periodico: ["recurring"], automatica: ["recurring"],
    gestor: ["accountant"], asesor: ["accountant"],
    // Owed money is on invoices; a reminder is the invoice sent again.
    owe: ["invoice"], owed: ["invoice"], owes: ["invoice"], deben: ["invoice"], debe: ["invoice"], deuda: ["invoice"], moroso: ["invoice"], impago: ["invoice"],
    recordatorio: ["invoice"], reminder: ["invoice"],
    // A credit note is what you issue to undo an invoice.
    abono: ["credit", "note"],
    // Other names for the same documents and parties.
    estimate: ["quote"], proposal: ["quote"], quotation: ["quote"], cotizacion: ["quote"], oferta: ["quote"], propuesta: ["quote"],
    provider: ["vendor"], proveedores: ["vendor"], buyer: ["client"], comprador: ["client"],
    interest: ["late", "fee"], penalty: ["late", "fee"], surcharge: ["late", "fee"],
    // A purchase made is a cost.
    compra: ["expense"], purchase: ["expense"], buy: ["expense"], purchased: ["expense"], gastado: ["expense"], gastados: ["expense"], comprado: ["expense"],
    // What is still unpaid sits on invoices.
    unpaid: ["invoice"], outstanding: ["invoice"], impagada: ["invoice"], impagadas: ["invoice"], impagado: ["invoice"], impagados: ["invoice"],
    // A fixed monthly fee is a recurring invoice.
    cuota: ["recurring", "invoice"], cuotas: ["recurring", "invoice"],
    // Deposits.
    advance: ["deposit"], retainer: ["deposit"], senal: ["deposit"], downpayment: ["deposit"],
    // Costs.
    cost: ["expense"], coste: ["expense"], gastos: ["expense"],
    // Team and roles.
    acceso: ["team", "member"], access: ["team", "member"],
    editor: ["role"], editora: ["role"], administrador: ["role"], administradora: ["role"], admin: ["role"], viewer: ["role"], lector: ["role"], rol: ["role"],
    // Catalog.
    sell: ["product"], sells: ["product"], vendo: ["product"], vendes: ["product"], service: ["product"], servicio: ["product"], servicios: ["product"],
    // Searching across everything.
    anything: ["global"], related: ["global"], relacionado: ["global"], relacionados: ["global"], cualquier: ["global"],
    // Tax authority = the fiscal status of an invoice.
    hacienda: ["verifactu"],
    // An intra-EU VAT number is checked against VIES.
    intracomunitario: ["vies"], intracomunitaria: ["vies"], intracommunity: ["vies"],
    encaja: ["suggestion"], encajan: ["suggestion"], candidato: ["suggestion"], candidates: ["suggestion"],
  }),
  phrases: [
    // A supplier's invoice/bill is a purchase, not a sales invoice: it is recorded as an expense.
    [/\b(?:facturas?|recibos?|tickets?|albaran(?:es)?) (?:de|del|d) (?:mi |mis |un |el |los |nuestro )?(?:proveedor(?:es)?|suministrador(?:es)?)\b/g, "gasto"],
    [/\b(?:facturas?|recibos?) (?:de|del) (?:la |el )?(?:luz|agua|gas|telefono|internet|electricidad|alquiler|seguro)\b/g, "gasto"],
    [/\b(?:supplier|vendor|purchase|utility|electricity|phone|energy|internet) (?:bill|invoice|receipt)s?\b/g, "expense"],
    [/\b(?:invoice|bill|receipt)s? (?:from|of) (?:a |the |my )?(?:supplier|vendor)s?\b/g, "expense"],
    // "send X a bill" is billing X (the noun-bill rule below would read it as a cost).
    [/\b(?:send|give|issue|mail|email) ((?:[a-z]+ ){1,2})(?:a|an) bills?\b/g, "bill $1", true],
    // As a noun, a bill is something you owe (a cost); as a verb it is invoicing someone and stays a family word.
    [/\b(?:the|a|my|this|that|our|an?|each) bills?\b/g, "expense"],
    // First-person payment/purchase statements are costs.
    [/\b(?:i|we) (?:paid|bought|spent|purchased)\b/g, "expense"],
    [/\b(?:pay|paid|paying|payments? to) (?:my |our |the |to )?(?:suppliers?|vendors?)\b/g, "expense"],
    [/\b(?:pagos?|pagar|pagado|pagadas?) (?:a|al|a los|a mis|a mi) (?:proveedor(?:es)?)\b/g, "gasto"],
    [/\b(?:he |hemos )?(?:pague|pagamos|compre|compramos)\b/g, "gasto"],
    [/\b(?:he|hemos) (?:pagado|comprado|gastado)\b/g, "gasto"],
    [/\bme he gastado\b/g, "gasto"],
    // Keeping a receipt or "save it" after a purchase is recording a cost; "save the invoice as a PDF" is not.
    [/\b(?:sube|subir|subeme|guarda|guardar|guardame|save|upload|add|anade|anadir)\b(?=(?: \w+){0,3} (?:tickets?|recibos?|receipts?|comprobantes?)\b)/g, "registrar", true],
    [/\b(?:guard(?:alo|ala|alos|alas)|save (?:it|them))\b(?!\s+(?:as|como|en)\b)/g, "registrar", true],
    // Receivables.
    [/\b(?:sin|aun sin|todavia sin) (?:cobrar|pagar)\b/g, "owed"],
    [/\b(?:no|aun no|todavia no|nunca) (?:me |nos )?(?:ha|han|has|he) (?:pagado|cobrado)\b/g, "owed"],
    [/\b(?:has|have|had|did) not (?:yet )?paid\b/g, "owed"],
    [/\bvan (?:tarde|retrasados?|atrasados?) con (?:el|los|su|sus) pagos?\b/g, "owed"],
    [/\blate (?:customer |client )?payments?\b/g, "owed overdue"],
    [/\b(?:me|nos) (?:deben|debe|adeudan)\b/g, "owed"],
    [/\b(?:how much|cuanto) (?:am i|are we|nos|me) owed\b/g, "owed"],
    // Bank movements.
    [/\b(?:card|bank|credit|debit) (?:charge|payment|movement)s?\b/g, "bank transaction"],
    [/\b(?:cargos?|ingresos?|abonos?|pagos?|movimientos?) (?:del|de la|en el|en la) (?:banco|tarjeta|cuenta)\b/g, "movimiento bancario"],
    [/\btax id\b/g, "taxid"],
    [/\btax (?:office|agency|authority|man)\b/g, "hacienda"],
    [/\b(?:people|companies|businesses|folks|persons?) (?:i|we) (?:work for|sell to|invoice|bill|serve)\b/g, "clients"],
    [/\b(?:gente|personas|empresas) (?:a la que|a las que|a quien|para la que|para quienes|a quienes) (?:vendo|facturo|trabajo|cobro)\b/g, "clientes"],
    [/\b(?:companies|people|businesses|who) (?:i|we) (?:buy|purchase|order) (?:\w+ )?from\b/g, "suppliers"],
    [/\b(?:a quien|a quienes|donde) (?:le |les )?(?:compro|compramos|pido)\b/g, "proveedores"],
    // Drafting a document is creating it ("prepare" alone is reading a tax summary).
    // ponytail: after a voiding verb anywhere in the sentence "draft" stays a noun ("cancel the last draft invoice").
    [drafting("cancel|void|anular|anula|cancelar|cancela|makulera|annullera"), "crear", true,
      drafting("discard|delete|remove|cancel|void|anular|anula|cancelar|cancela|makulera|annullera", String.raw`(?<!\b(?:the|this|that|my|our|a) )`)],
    [/\b(please|pls|you|we|i|just|then|will|should|must|can|could|would|us) invoice\b(?! \d)/g, "$1 bill", true],
    // Late payers and what is still to collect.
    [/\b(?:late|slow|behind|delayed) (?:in |on |with )?(?:paying|payments?)\b|\bpaying (?:me )?late\b/g, "owed overdue"],
    [/\b(?:por|pendientes? de|falta por|faltan? por|queda por) (?:cobrar|cobro)\b/g, "owed"],
    [/\b(?:ya |me )?(?:han|ha) (?:abonado|ingresado|transferido)\b/g, "marcar pagada", true],
    [/\b(?:har|hade) (?:betalat|betalt)\b/g, "markera betald", true],
    [/\b(?:paid|settled) (?:me|us)\b/g, "mark paid", true],
    [/\b(?:settled|paid|cleared) (?:their|his|her|its|the|my) invoices?\b/g, "mark invoice paid", true],
    [/\b(?:facturas?|cuotas?) mensuales?\b/g, "factura recurrente"],
    [/\bdeja(?:r|s)? de\b/g, "parar", true],
    [/\bvuelv(?:e|es|o)? a (?:activar|encender|poner)\b/g, "reanudar", true],
    // Recurring on/off.
    [/\b(?:put|place|keep) (?:\w+ ){0,6}on hold\b/g, "pause", true],
    [/\b(?:start|begin|resume|restart)\b(?=[^,;]*\bagain\b)/g, "resume", true],
    // Who has access.
    [/\bwho (?:can|may|has|have) (?:see|access|view|open|enter)\b/g, "list team members"],
    [/\b(?:buy|buying|bought|purchase) from\b/g, "suppliers"],
    // "to invoice X" is only ever the verb.
    [/\b(need|want|have|has|must|should|going|like|ready|trying|try) to invoice\b/g, "$1 to bill"],
    // Time off.
    [/\btak(?:e|ing|es) (?:(?:next|this|a|some|the|few|two|three|\d+) )*(?:week|weeks|day|days|month|months|afternoon|morning|monday|tuesday|wednesday|thursday|friday) off\b/g, "request leave", true],
    // Giving someone access is inviting them.
    [/\b(?:dale|dame|dar|da|give|grant)\b (?:him |her |them |le )?(?:acceso|access)\b/g, "invitar acceso", true],
    // "sube el precio" raises a price; "sube este ticket" uploads.
    [/\b(?:sube|subir|subele|upload)\b (?:el |los |la |las )?(?:precios?|tarifas?)\b/g, "actualizar precio", true],
    // Paying tax is reading what you owe, not paying an invoice.
    [/\b(?:pago|pagar|paga|pagas|pagamos|pay|owe|debo|deber|betala|betalar)\b(?= (?:\w+ ){0,4}(?:iva|irpf|vat|impuestos?|taxes|tax|moms|momsen|skatt|skatter)\b)/g, "total"],
    [/(?<=\b(?:iva|irpf|vat|impuestos?|taxes|tax|moms|momsen|skatt|skatter)\b(?: \w+){0,3} )\b(?:pago|pagar|paga|pagas|pagamos|pay|owe|debo|deber|betala|betalar)\b/g, "total"],
    [/\b(?:owe|debo|deber) (?:on|de|en|del|por) (?:the |el |mi )?(?:modelo )?(\d{3})\b(?!\s*(?:\u20ac|\$|euros?|eur|usd|dollars?))/g, "total $1"],
    // Recurring billing in plain words.
    [/\b(?:cada mes|todos los meses|every month|each month|monthly (?:billing|invoices?)|mensualmente)\b/g, "recurring invoice"],
    [/\bturn (?:(?:it|this|that|the [a-z]+(?: [a-z]+)?) )?(?:back )?on\b/g, "resume", true],
    [/\bturn (?:(?:it|this|that|the [a-z]+(?: [a-z]+)?) )?off\b/g, "pause", true],
    // Non-kitchen expense receipts / fuel tickets and client-field updates (#331).
    [/\b(?:tickets?|recibos?|comprobantes?|facturas?) de (?:gasolina|combustible|diesel|parking|aparcamiento|peaje|taxi|uber|cabify|comida|restaurante|hotel|viaje|vuelo|tren|material|oficina|compra)\b/g, "gasto"],
    [/\b(?:fuel|gas|petrol|parking|toll|taxi|hotel|meal|travel|office) (?:ticket|receipt|bill)s?\b/g, "expense"],
    [/\b(?:apunta|apuntar|anota|anotar|registra|registrar|sube|subir|guarda|guardar|mete|meter) (?:este |esta |el |la |un |una |mi )?(?:tickets?|recibos?|comprobantes?)(?! (?:de )?cocina)\b/g, "registrar gasto", true],
    [/\b(?:the )?(?:client|customer) (?:address|billing address|email|phone|name|contact details)\b/g, "client"],
    [/\b(?:la |el )?(?:direccion|domicilio|correo|email|telefono|nombre) (?:de |del |de mi )cliente\b/g, "cliente"],
    [/\b(?:concili(?:a|ar|ame)|reconcil(?:e|ing)) (?:el |la |mi |mis |the |my )?(?:banco|cuentas? bancarias?|extractos?|bank|bank accounts?|statements?)\b/g, "conciliar transaction invoice", true],
    [/\bconciliacion bancaria\b/g, "transaction invoice"],
    // Swedish (sv) phrases
    [/\bse (?:(?:mina|alla|dina|vara|senaste|obetalda|forfallna|min|din|en|ett) ){0,2}(fakturor|faktura|offerter|offert|utgifter|utgift|kunder|leverantorer|produkter|bankkonton|konton|transaktioner|kvitton)\b/g, "visa $1"],
    [/\b(skapa|hamta|duplicera|skicka|markera|granska|visa|radera|uppdatera|andra|bokfor|registrera|betala|kreditera) (?:(?:ett|en|utkast|till|befintlig|min|din|denna|ny) ){0,3}faktura\b/g, "$1 invoice"],
    [/\b(?:ett|en|min|din|vara|befintlig|betald|forfallen|obetald|ny) faktura\b/g, "invoice"],
    // A bare "faktura" stays out of LEXICON (a Czech "Faktura smazat" is a pinned zero-hit); these modifiers
    // name the Swedish invoice: "kundens faktura" (possessor + object), "felaktig faktura" (an error report).
    [/\b(felaktig|felaktigt|kundens) faktura\b/g, "$1 invoice"],
    [/\bfaktura (?:efter id|via epost|som betald)\b/g, "invoice"],
    [/\bleverantorsfaktur(?:a|or)\b/g, "expense"],
    [/\bstam(?:ma)? av (?:banken|kontot|transaktioner(?:na)?)\b/g, "match transaction invoice", true],
    [/\bstam(?:ma)? av\b/g, "match", true],
    [/\bta bort\b/g, "delete", true],
    [/\bvarje manad\b/g, "recurring invoice"],
    // #331 UP-04. Correcting, voiding or cancelling an ISSUED invoice is a credit note (factura rectificativa):
    // the tax record is rectified, never erased. A draft is still edited or deleted, and a recurring invoice
    // is paused, so those objects keep their own verbs. Runs after the sv rules ("en faktura" -> "invoice").
    [/\b(?:corregir|corrige|corrigeme|corrigela|correct|fix|amend|arreglar|arregla|arreglala|rectify|ratta|korrigera)\b(?=(?: [\w-]+){0,4} (?:facturas?|invoices?|faktura|fakturan|fakturor|fakturorna)\b)(?!(?: [\w-]+){0,7} (?:borrador(?:es)?|drafts?|utkast|fakturautkast|recurrentes?|recurring|aterkommande|periodicas?|mensual(?:es)?|monthly))/g, "rectificar", true],
    // Voiding/cancelling (VOID_REWRITE): applied after the negation analysis, see parseQuery.
    VOID_REWRITE,
    // A mistake on an invoice points at the credit note too, also in a question ("tiene un error, ¿cómo la arreglo?").
    // Relevance only: the noun never unlocks an action, so a question still reads first.
    // A DRAFT with an error is edited or deleted, never rectified (#385 es-129, en-137, en-144..146; same draft
    // exclusion as the voiding rule above).
    [invoiceError(""), "$1 rectificativa", false, invoiceError(String.raw`(?!.*\b(?:borrador(?:es)?|drafts?|utkast|fakturautkast)\b)`)],
    [/^(?=.*\b(?:facturas?|invoices?|faktura|fakturan)\b)(.*\b(?:refund|reembolsar|reembolsa|devolver|devuelve)\b.*)$/, "$1 rectificativa"],
    // Charging a late fee applies it; it is not collecting a payment.
    [chargeFee(""), "aplicar", true, chargeFee("|tack|slap|put|stick|levy|impose")],
    [/\b(?:eu|intra community|intracommunity) vat (?:number|id|no)\b/g, "vies taxid"],
  ],
  families: [
    // "how much / cuanto ...": an aggregate to read, never an action.
    { kind: "read", verb: false, keep: true, words: ["cuanto", "cuanta", "cuantos", "cuantas"], primary: ["list", "get"], secondary: ["report", "search"] },
    // Money the customers have not paid yet: it lives on invoices.
    { kind: "read", verb: false, keep: true, words: ["owe", "owed", "owes", "deben", "debe", "deuda", "deudas", "impago", "impagos", "adeudado"], primary: ["list", "search"], secondary: ["report"], tokens: ["invoice"] },
  ],
};

/* ------------------------------------------------------------------ */
/*  Normalisation                                                      */
/* ------------------------------------------------------------------ */

/** Verb particles that end an EN noun run ("kick a user OUT of the workspace"): never the head of a compound. */
const PARTICLES: ReadonlySet<string> = new Set(["out", "in", "off", "up", "down", "now", "over", "away", "back"]);
/** Nouns the lexicons know (keys and the domain words they map to): never a person's name in an idiom ("fire the webhook"). */
let domainWords: ReadonlySet<string> | undefined;
function isDomainWord(w: string): boolean {
  domainWords ??= new Set([LEXICON, USER_LEXICON.synonyms].flatMap((t) => Object.entries(t).flatMap(([k, v]) => [k, ...v])));
  return domainWords.has(w) || domainWords.has(singular(w));
}

/** Own-property lookup of the first matching key: "constructor" is a word, not an inherited member. */
function lookup(table: Readonly<Record<string, readonly string[]>>, ...keys: string[]): readonly string[] {
  for (const k of keys) if (Object.hasOwn(table, k)) return table[k]!;
  return [];
}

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

/** Transport/pagination inputs shared by dozens of tools: they say nothing about what a tool is for. */
const GENERIC_FIELDS = new Set(["id", "ids", "limit", "offset", "after", "fields", "confirm", "idempotency", "key", "idempotencykey", "q", "query"]);

function fieldWordsOf(fields: readonly string[] | undefined): Set<string> {
  const out = new Set<string>();
  for (const f of fields ?? []) {
    // Split BEFORE folding: camelCase is lost once lowercased ("paidDate" -> paid, date).
    for (const part of f.split(/(?<=[a-z0-9])(?=[A-Z])|[^A-Za-z0-9]+/)) {
      const w = fold(part);
      if (w.length >= 3 && !GENERIC_FIELDS.has(w)) { out.add(w); out.add(singular(w)); }
    }
    // The whole name too ("taxId" -> taxid): the way a query can spell a compound field.
    const whole = fold(f);
    if (whole.length >= 3 && !GENERIC_FIELDS.has(whole)) out.add(whole);
  }
  return out;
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
    fieldWords: fieldWordsOf(tool.inputFields),
    strongIds: new Set([...idsIn(NAME_MODEL, name), ...idsIn(TEXT_MODEL, title)]),
    weakIds: new Set(idsIn(TEXT_MODEL, fold(tool.description))),
    verb,
    nameTokens,
    subject: nameTokens.filter((t, i) => i !== verbIndex && t !== "frihet" && t !== "to" && t !== "for").map(singular),
    removing: REMOVING_EFFECTS.has(effectOf(tool.name) ?? "") || REVERSIBLE_REMOVALS.has(tool.name)
      || (effectOf(tool.name) === "privilege_change" && verb !== undefined && REMOVING_VERBS.has(verb)),
    privilege: effectOf(tool.name) === "privilege_change" && !(verb !== undefined && REMOVING_VERBS.has(verb)),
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
function expandContractions(s: string, intent: boolean): string {
  if (intent) {
    s = s.replace(/[\u2018\u2019`\u00b4]/g, "'")
      // Unpunctuated chat (#385 review round 3): "dont", "didnt", "wont", "cant", "isnt" are the same negations.
      .replace(/\b(do|does|did|is|are|was|were|has|have|had|could|would|should|must|need)nt\b/g, "$1 not").replace(/\bcant\b/g, "can not").replace(/\bwont\b/g, "will not")
      // Two negations cancel (#385 review round 3): "I can't not delete the invoice" asks the deletion.
      .replace(/\b(?:ca|can|do|does|did|could|would|should|must|wo|will)(?:n't| not) not\b/g, " ");
  }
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
    .replace(/'m\b/g, " am")
    // "the client's address": the possessive is not part of the noun.
    .replace(/(\w)'s\b/g, "$1");
}
/** A bare number followed by one of these is an amount, not a model number ("pagué 347 euros"). */
const CURRENCY = new Set(["euro", "euros", "eur", "usd", "dolar", "dolares", "dollar", "dollars", "gbp", "libras", "pounds"]);
const JOINERS = new Set(["y", "and", "or", "e", "o", "u"]);

const ES_HUNDREDS: Readonly<Record<string, number>> = table({
  doscientos: 200, doscientas: 200, trescientos: 300, trescientas: 300, cuatrocientos: 400, cuatrocientas: 400, quinientos: 500, quinientas: 500,
  seiscientos: 600, seiscientas: 600, setecientos: 700, setecientas: 700, ochocientos: 800, ochocientas: 800, novecientos: 900, novecientas: 900, ciento: 100,
});
const UNITS: Readonly<Record<string, number>> = table({
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9,
});
const TENS: Readonly<Record<string, number>> = table({
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
  diez: 10, once: 11, doce: 12, trece: 13, catorce: 14, quince: 15, veinte: 20, treinta: 30, cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70, ochenta: 80, noventa: 90,
});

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

/** Genitive prepositions (es/en/fr/pt/it/ca/sv) and the articles that may follow them; group 1 is the owner noun. */
const GENITIVE = /\b(?:de|del|of|du|do|da|di|dels|della|dello|dei|des|for)\s+(?:(?:la|el|los|las|the|a|o|os|as|le|les|il|lo|mi|mis|my|su|sus|their|his|her|our|un|una|an|de|del|of)\s+)*([a-z0-9]+)/g;
/** Pronouns that may stand for the whole object of a verb (they are stopwords, so they never search). */
const PRONOUN_OBJECTS = new Set(["that", "this", "it", "them", "these", "those", "este", "esta", "ese", "esa", "estos", "estas", "esos", "esas", "det", "den"]);
/** Coordinating conjunctions (es/en/pt/it/ca/sv/de/fr) and the articles that may follow; group 1 is the joined noun. */
/**
 * Swedish definite singular forms ("offerten", "kunden", "utgiften", "produkten", "webhooken", "kvittot") -> the
 * indefinite LEXICON key (#385 sv-definite, issue #385 "radera offerten" / "radera kunden"). Only the raw word is
 * stripped, and never a word ending in -s: the genitive "kundens" must not read as the client (#384 round 3). It is
 * tried on every word, only after every other key: in the fixtures its one foreign hit was the German "des Kunden",
 * which the caller skips as a genitive.
 */
function svIndefinite(t: string): string[] {
  if (t.length < 5 || t.endsWith("s")) return [];
  const m = /^(.{3,}?)(?:en|et|n|t)$/.exec(t);
  return m ? [m[1]!] : [];
}

export function parseQuery(raw: string, lexicon: UserLexicon = USER_LEXICON): ParsedQuery {
  return { ...parse(raw, lexicon, true), scored: parse(raw, lexicon, false) };
}

/** `intent` false: the query without the #385 intent layer (its words, rewrites, negation and removal analysis). */
function parse(raw: string, lexicon: UserLexicon, intent: boolean): ParsedQuery {
  const known = (w: string) => intent || !INTENT_WORDS.has(w);
  const families = intent ? [...VERB_FAMILIES, ...lexicon.families] : [...MAIN_FAMILIES, ...lexicon.families];
  const familyWords = new Set(families.flatMap((f) => f.words));
  const folded = fold(raw);
  // Ids are read from the first ID_WINDOW characters; the caller is told when the rest was not read.
  const idsCutAt = folded.length > ID_WINDOW ? ID_WINDOW : undefined;
  let full = expandContractions(folded.slice(0, ID_WINDOW), intent);
  const truncated = full.length > TEXT_WINDOW;
  const diagnostic = DIAGNOSTIC_TOKEN.test(full);
  DIAGNOSTIC_TOKEN.lastIndex = 0;
  if (diagnostic) full = full.replace(DIAGNOSTIC_TOKEN, " ");
  // "... ya no hace falta bórrala": an imperative with its clitic, last and unpunctuated, is a clause of its own.
  if (intent) full = full.replace(/(?<=[a-z]) +([a-z]+l[oa]s?)\s*$/, (m, w: string) => (removalClitic(w) !== undefined && !/[aei]rl[oa]s?$/.test(w) ? `,${m}` : m));
  // "da de baja a Marta": a person, not a thing; with no noun of its own it means a team member.
  let personObject = /\b(?:dar?|dame|dale|danos) de baja a (?!(?:un|una|el|la|los|las|mi|mis|mis)\b)[a-z]+/.test(full);
  // A question ("¿ya han abonado la factura?", "did Acme pay?") reads: statement-to-command rewrites never apply to it.
  const isQuestion = /[?\u00bf]/.test(raw) || QUESTION_START.test(folded.trimStart());
  // #385 review round 1: a removed part of a document is an update of it, read before the lexicon phrases fold
  // "el telefono del cliente" into "cliente".
  const unnamed = intent ? removalInName(full) : full;
  const namedRemoval = unnamed !== full;
  if (intent) full = cardNoun(partRemovalToUpdate(unnamed));
  // "leave the client alone" keeps a record; it is no absence.
  if (intent) full = full.replace(/\bleave (?=(?:the|a|an|this|that|my|our|his|her|their|everything|everyone|all)\b)/g, "keep ");
  const phrase = (p: readonly [RegExp, string, boolean?, RegExp?]) => { if (!(p[2] && isQuestion)) full = full.replace((intent && p[3]) || p[0], p[1]); };
  for (const p of lexicon.phrases) if (!intent || p !== VOID_REWRITE) phrase(p);
  for (const p of PHRASES) phrase(p);
  if (intent) for (const p of INTENT_PHRASES) phrase(p);
  // Then implicit removals bound to their object, and negation and relative clauses by clause (see each function).
  const implicit = intent ? markImplicitRemoval(full) : { text: full, person: false };
  const unasked = intent ? dropUnaskedRemoval(implicit.text) : { text: full, protect: [], keep: [] };
  const removalWords = (t: string) => t.split(/[^a-z0-9]+/).filter((w) => DELETE_WORDS.has(w) || VOID_WORDS.has(w)).length;
  const negatedRemoval = unasked.protect.length > 0 && removalWords(unasked.text) < removalWords(implicit.text);
  full = unasked.text;
  // The cancel/void rewrite reads what the negation analysis left: a negated "cancel" is gone (H4).
  if (intent && lexicon.phrases.includes(VOID_REWRITE)) phrase(VOID_REWRITE);
  personObject ||= implicit.person;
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
    // An elided article is not part of its noun (ca/fr/it: "l'observacio", "d'entree", "dell'ordine").
    .map((i) => (intent ? tokens[i]!.replace(/^(?:l|d|n|s|qu|dell|all|nell|sull)'(?=[a-z])/, "") : tokens[i]!))
    .filter((t) => !(dropMarkers && (MODEL_MARKERS.has(t) || NUMBER_PREFIX.has(t))))
    .filter((t) => !YEAR.test(t) || !yearSeen);
  const content = terms0.filter((t) => t.length >= 2 && !STOPWORDS.has(t));
  // A query of only stopwords still searches, instead of silently browsing.
  const base = (content.length > 0 || hasIds || yearSeen ? content : terms0).slice(0, MAX_TERMS);

  // Verb families any word names; the HEAD verb alone decides what a mutating tool may do.
  const words = wordsOf(windowTokens.join(" "));
  const stem = (w: string) => declitic(w, familyWords, intent);
  const normalised = words.map(stem);
  const hit = families.filter((f) => normalised.some((w) => f.words.includes(w)));
  const firstContent = (text: string) => wordsOf(text).map(stem).find((w) => !STOPWORDS.has(w));
  const verbHead = (w: string | undefined) => w !== undefined && families.some((f) => f.verb !== false && f.words.includes(w));
  // "I started work, clock me in": a first clause with no verb is context; the command is the clause that has one.
  const clauses = cleaned.slice(0, TEXT_WINDOW + 1).split(/[,;]+/);
  let headWord = firstContent(clauses[0] ?? "");
  let headClause: Set<string> | undefined;
  if (!verbHead(headWord)) {
    // Only reads and ordinary writes move to a later clause: a removing or regulatory verb (submit, close, run) must
    // LEAD the query.
    const laterVerb = (w: string | undefined) => w !== undefined && families.some((f) => f.verb !== false && f.words.includes(w) && f.kind !== "act");
    const at = clauses.findIndex((c, i) => i > 0 && laterVerb(firstContent(c)));
    if (at > 0) { headWord = firstContent(clauses[at]!); headClause = new Set(wordsOf(clauses[at]!)); }
  }
  if (intent && !verbHead(headWord)) {
    // Unpunctuated chat (#385 review round 3): "el cliente ... todavia no nos ha pagado aplicale el recargo", "do not
    // remove expense EXP-310 just change the total". The first later word that a read, an ordinary write or a
    // LATER_ACTS verb names heads the query, never a removing or regulatory one.
    const ws = wordsOf(cleaned.slice(0, TEXT_WINDOW + 1));
    const laterVerb = (w: string) => families.some((f) => f.verb !== false && f.words.includes(w) && (f.kind !== "act" || f.primary.every((v) => LATER_ACTS.has(v))));
    // An imperative has no subject or subordinator right before it ("before I ADD the customer" is not a request), and
    // no determiner: "from our LIST" is a noun (review round 4).
    const bound = (i: number) => SUBORDINATE.has(ws[i - 1] ?? "") || DETERMINERS.has(ws[i - 1] ?? "") || (SUBORDINATE.has(ws[i - 2] ?? "") && !NOUN_BEFORE.has(ws[i - 2] ?? ""));
    const at = ws.findIndex((w, i) => i > 0 && laterVerb(declitic(w, familyWords)) && !bound(i));
    if (at > 0) { headWord = declitic(ws[at]!, familyWords); headClause = new Set(ws.slice(at)); }
  }
  // A question ("how much do I bill", "what did I pay") asks to READ: it never unlocks an action, whatever verb it contains.
  const asksQuestion = isQuestion;
  const headFamily = headWord === undefined ? undefined : families.find((f) => f.verb !== false && f.words.includes(headWord) && !(asksQuestion && f.kind !== "read"));
  const spoken = wordsOf(cleaned);
  const verbWords = new Set(hit.filter((f) => !f.keep).flatMap((f) => f.words));
  const isVerbWord = (t: string) => verbWords.has(t) || verbWords.has(stem(t));
  const rest = base.filter((t) => !isVerbWord(t));
  // Verb intent only when something besides the verb remains ("registrar gasto");
  // a bare verb ("delete") keeps plain lexical search. With ids, verbs are never terms.
  const useIntent = hit.length > 0 && rest.length > 0;
  const searchTerms = useIntent || hasIds ? rest : base;
  // "get rid of that" / "borra esto": the verb is all the query names besides a demonstrative or personal pronoun.
  const vagueRemoval = hit.length > 0 && rest.length === 0 && terms0.some((t) => PRONOUN_OBJECTS.has(t))
    && normalised.some(isRemovalWord);

  const primary = new Set<string>();
  const secondary = new Set<string>();
  if (useIntent) {
    // A write/act verb counts only as the HEAD ("how many hours did my team log"); an error word, not by an implied removal.
    for (const f of hit) {
      if ((f.kind !== "read" && f !== headFamily) || (f.primary.length === 0 && normalised.includes(REMOVAL_MARK))) continue;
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
  const knownNoun = (t: string) => /^\d+$/.test(t) || NOUN_MODIFIERS.has(t) || isDomainWord(t)
    || lookup(FOREIGN_LEXICON, singular(t), t).length > 0 || svIndefinite(t).some(isDomainWord);
  const bareNoun = defaultRead && content.length > 0 && content.every(knownNoun);
  // Is there a word where a verb would be that may ask for a removal in other words? Each part of the query (a separator, a
  // coordinator or a conjunction opens one) is read up to its first verb, or up to a noun that is not marked as an object
  // ("invoice 12"; "y la vieja tirala" goes on), a capitalised name or the word after a negator. It reads the whole text,
  // also past the limit of the parser.
  let open = true, negated = false, sentence = true, before = "";
  const unknownVerb = REMOVAL_OUTCOME.test(fold(raw)) || intent && (raw.replace(/\b\p{L}+n['\u2019]t\b/giu, "not").match(/[\p{L}\p{N}_]+|[,;.:&+/()!?\n\u2013\u2014]|(?<=\s)-(?=\s)/gu) ?? []).some((word) => {
    const w = word.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase(), last = before, starts = sentence;
    before = /^\d+$/.test(w) && PREPOSITIONS.has(last) ? last : w; // "for 300 EUROS"
    sentence = /^[;.:!?\n]$/.test(w);
    if (!/^[\p{L}\p{N}_]/u.test(w) || COORDINATORS.has(w) || CONJUNCTIONS.has(w)) { open = true; negated = false; return false; }
    if (NEGATORS.has(w)) { negated = true; return false; }
    if (!open || STOPWORDS.has(w) || DETERMINERS.has(w) || PREPOSITIONS.has(w)) return false;
    if (PREPOSITIONS.has(last)) return false; // a complement: "the one FOR ACME bin it"; not after "to" ("I want TO BIN it")
    const verb = stem(w);
    if (negated) { open = negated = false; return false; } // "no BORRES la factura": whatever it is, it is not asked for
    if (isRemovalWord(verb)) return true;
    if (knownNoun(w) || /\d/.test(w)) { open = DETERMINERS.has(last) || NOUN_MODIFIERS.has(last) || NOUN_MODIFIERS.has(w); return false; }
    open = false;
    return !(familyWords.has(verb) || (!starts && /^\p{Lu}\p{Ll}/u.test(word)));
  });
  const asking = intent && !isQuestion && !words.some((w) => NEGATORS.has(w)) && !normalised.some(isRemovalWord);
  const role = words.length - 1;
  // "<verb> Ana (to|as|de) admin": ends in a role with no article before it, and names no other record.
  const assignsRole = asking && ((hit.length === 0 && role > 1 && role < 8 && ROLE_NAME.test(words[role]!) && !DEFINITE.has(words[role - 1]!) && !NOT_ASSIGNED.has(words[role - 1]!)
    && !DEFINITE.has(words[0]!) && !words.slice(0, role).some((w) => isDomainWord(w) && !["member", "user"].includes(singular(w))))
    || (hit.length === 0 && !DEFINITE.has(ROLE_CHANGE.exec(folded.trim())?.[1] ?? "the")));
  const givesAccess = asking && (ACCESS_GIVEN.test(folded) || FOREIGN_ADD.test(folded.trim()) || (INVITATION.test(folded) && headFamily?.primary.some((v) => v === "send" || v === "create") === true));
  const grantsAccess = (ACCESS_GRANT.test(folded) && !isQuestion) || givesAccess;

  // ponytail: only the English "X's Y"; other genitives read X as the object.
  const possessors = new Set([...(folded.match(/\bkundens\b/g) ?? []), ...[...folded.matchAll(/\b(?!(?:it|he|she|that|what|there|here|who|how|where|let|this)\b)([a-z0-9]+)['\u2019]s [a-z]/g)].map((m) => m[1]!)]);
  // A noun right after a genitive preposition names the owner ("la factura del cliente", "the invoice of the client").
  const genitive = new Set([...cleaned.matchAll(GENITIVE)].map((m) => m[1]!));
  const removalAt = intent ? normalised.findIndex(isRemovalWord) : -1;
  // "elimna el cliente": a misspelt removal verb that opens the query, two words before a record.
  const opening = words.findIndex((w) => !STOPWORDS.has(w) && !VOLITIONALS.has(w)), verb = words[opening] ?? "";
  const unsure = verb.length > 3 && !FAMILY_WORDS.has(verb) && !/(?:ed|[aei]d[oa]s?)$/.test(verb) && isDomainWord(words[opening + 2] ?? "")
    && [...REMOVAL_WORDS].some((w) => w.length > 4 && oneEdit(verb, w));
  const removalObjects: string[][] = [];
  const genitiveObjects: string[][] = [];
  // "borralo ahora mismo", "eliminala", "esborra-la", "elimina-o", "delete it": the clitic is the object, so the words
  // after the verb are not what is removed; its antecedent is (`antecedents` below). sv/de den, det, das, die ... are a
  // pronoun only at the end of their clause or before a function word; else an article ("radera DEN gamla offerten").
  const clitic = removalAt >= 0 ? removalClitic(cleaned) : undefined;
  const [pronoun = "", next = ""] = removalAt >= 0 ? words.slice(removalAt + 1) : [];
  const den = removalAt >= 0 ? new RegExp(`\\b${words[removalAt]} (?:den|det|dem|das|die|ihn|sie|es|le|les|lo)\\b`).exec(cleaned) : null;
  const cliticRemoval = clitic !== undefined || /^(?:it|them)$/.test(pronoun) || (den !== null
    && (/^ *(?:[^\w ]|rectificativa$|$)/.test(cleaned.slice(den.index + den[0].length)) || [STOPWORDS, CONJUNCTIONS, SUBORDINATE, ADVERBS, INTENSIFIERS, PREPOSITIONS].some((set) => set.has(next))));
  // EN noun-noun compounds in a removal (#385 F5): after an English determiner, every lexicon noun before the last
  // one of the run only modifies it ("delete the old client invoice" removes the invoice, "the client note" the note).
  const modifiers = new Set<string>(), heads = new Set<string>();
  let part = false; // "delete my subscription reminder EMAIL": a part named after its record
  if (removalAt >= 0) {
    for (let i = 0; i < tokens.length; i++) {
      if (!/^(?:the|an?|my|our|your|their|his|her|its|this)$/.test(tokens[i]!)) continue;
      const run: string[] = [];
      for (let j = i + 1; j < tokens.length && !STOPWORDS.has(tokens[j]!) && !PARTICLES.has(tokens[j]!) && !familyWords.has(declitic(tokens[j]!, familyWords)); j++) run.push(tokens[j]!);
      const stop = tokens.findIndex((w, j) => j > i && STOPWORDS.has(w)), phrase = tokens.slice(i + 1, stop < 0 ? undefined : stop);
      if (isRemovalWord(tokens[i - 1] ?? "") && new RegExp(`^${PART_NOUN}$`).test(phrase[phrase.length - 1]!)) part = true;
      run.filter((w) => isDomainWord(w) || w === "test").forEach((w, k, all) => (k < all.length - 1 ? modifiers : heads).add(w));
    }
    heads.forEach((w) => modifiers.delete(w)); // "the EXPENSE receipt never came, delete the expense"
  }
  // The removal's own object: its first object word that is not a modifier ("the OLDER quotes", "las DEMAS facturas").
  let removedHead: string[] = [];
  // "delete the draft NEVER sent to the client": what follows describes the object, it is not one.
  const objectEnd = words.findIndex((w, i) => i > removalAt + 1 && POST_NEGATORS.has(w));
  let described = false;
  const nouns = new Set<string>();
  const terms: string[] = [];
  let firstObject: string[] = [];
  const laterObjects: string[][] = [];
  for (const t of new Set(searchTerms)) {
    if (!terms.includes(t)) terms.push(t);
    const s = singular(t);
    nouns.add(s);
    // ES plurals of -al/-or/-on/-en/-ar words: "trimestrales" -> "trimestral".
    const es = t.replace(/(al|or|on|en|ar)es$/, "$1");
    const bare = t.replace(/es$/, "");
    // A definite form after a genitive preposition is an owner ("des Kunden" is German, "for kunden" a possessor).
    const native = lookup(LEXICON, ...[s, t, es, bare].filter(known), ...(genitive.has(t) || !intent ? [] : svIndefinite(t)));
    const translated = [...native, ...(native.length === 0 && intent ? lookup(FOREIGN_LEXICON, s, t) : []), ...lookup(lexicon.synonyms, ...[s, t, es, bare].filter(known))];
    for (const en of translated) { nouns.add(singular(en)); if (!terms.includes(en)) terms.push(en); }
    // The object is the first noun of the clause that holds the command ("..., change that expense" acts on the expense).
    // A possessor is not the object: "the client's invoice" and "kundens faktura" act on the invoice.
    // An identifier marker ("(id 309)", "ref 12") names no object (#385 review round 3: "id" is also a name token).
    if (intent && ID_MARKERS.has(t)) continue;
    if (!possessors.has(t) && !modifiers.has(t) && (headClause === undefined || headClause.has(t))) {
      if (firstObject.length === 0) firstObject = [s, ...translated.map(singular)];
      else if (intent && !genitive.has(t)) laterObjects.push([s, ...translated.map(singular)]);
    }
    if (removalAt >= 0 && objectEnd >= 0 && words.indexOf(t) > objectEnd) described ||= [s, ...translated].some((x) => OBJECT_NOUNS.has(x));
    else if (removalAt >= 0 && words.lastIndexOf(t) > removalAt && !possessors.has(t) && !modifiers.has(t) && !genitive.has(t)) {
      removalObjects.push([s, ...translated.map(singular)]);
      if (removedHead.length === 0 && !NOUN_MODIFIERS.has(t)) removedHead = [s, ...translated.map(singular)];
    }
    if (genitive.has(t) || cleaned.includes(` pa ${t} `)) genitiveObjects.push([s, ...translated.map(singular)]);
  }

  const translate = (t: string) => {
    const s = singular(t);
    const native = lookup(LEXICON, s, t, t.replace(/(al|or|on|en|ar)es$/, "$1"), t.replace(/es$/, ""), ...svIndefinite(t));
    return [s, ...[...native, ...(native.length === 0 ? lookup(FOREIGN_LEXICON, s, t) : []), ...lookup(lexicon.synonyms, s, t)].map(singular)];
  };
  // What a clitic or "it" may point at (review round 5, H-1): the one OBJECT_NOUNS noun before the verb that is neither
  // the complement of another noun ("the quote FOR this client"; a party's complement is, "the client OF THE INVOICE")
  // nor of another gender or number than the clitic. Of a party and one record, the party right before a negator did not
  // act ("el proveedor NO mando el gasto, borralo"). When several, or none, remain, it is vague.
  const antecedents = new Map<string, string[]>();
  let named = false;
  if (cliticRemoval) {
    let of = "", prev = "", actor = "", form: string | undefined;
    for (const [i, w] of words.slice(0, removalAt).entries()) {
      if (COMPLEMENT.test(w) || (/^(?:no|i)$/.test(w) && translate(words[i + 1]!).some((x) => OBJECT_NOUNS.has(x))) || (w === "su" && DETERMINERS.has(words[i + 1]!))) { of = prev || "?"; prev = ""; if (of === "?") form = AGREEMENT[w]; continue; }
      if (NEGATORS.has(w) && PARTIES.has(prev) && !isDomainWord(words[i + 1]!)) actor = prev;
      if (/\d|^wrong$/.test(w) || NOUN_MODIFIERS.has(w) || AUXILIARIES.has(w)) continue;
      if (DETERMINERS.has(w) || AGREEMENT[w] !== undefined) { if (of === "" || of === "?") form = AGREEMENT[w]; prev = ""; continue; }
      const noun = /^(?:reminder|recordatorio)$/.test(w) || familyWords.has(declitic(w, familyWords)) ? undefined : translate(w).find((x) => OBJECT_NOUNS.has(x) || x === "draft");
      if (noun !== undefined) {
        named = true;
        const complement = of !== "" && of !== "?" && !PARTIES.has(of);
        const agrees = form === undefined || AGREEMENT[clitic ?? ""] === undefined || form === AGREEMENT[clitic!];
        if (!complement && agrees) antecedents.set(noun, translate(w));
        form = undefined;
      }
      prev = noun ?? (isDomainWord(w) ? w : of);
      of = "";
    }
    if ([...antecedents.keys()].some((n) => n !== "draft" && !PARTIES.has(n))) antecedents.delete("draft"); // "el borrador del presupuesto"
    if (antecedents.size === 2 && pronoun !== "them") antecedents.delete(actor);
  }
  // A removal verb whose object names nothing removable does not act on another noun of the query when it stands inside a
  // name ("add VENDOR Kick Start Ltd"), after such an article ("radera den nu") or before a described one (objectEnd).
  const names = (known: (w: string) => boolean) => removalObjects.length === 0 || removalObjects.some((c) => c.some(known));
  const nameless = described ? !names((w) => OBJECT_NOUNS.has(w)) : !personObject && !names(isDomainWord)
    && (den !== null || (isDomainWord(words[removalAt - 1] ?? "") && cleaned.includes(`${words[removalAt - 1]} ${words[removalAt]}`)));
  // A keep phrase never protects the object a removal itself names (M3d: "keep the latest quote and delete the older quotes").
  const protectedObjects = unasked.protect.filter((w) => !(unasked.keep.includes(w) && translate(w).some((x) => removedHead.includes(x)))).map(translate);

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
    bareNoun,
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
    correction: hit.some((f) => f.corrects) && !normalised.some((w) => DELETE_WORDS.has(w) && known(w)) && CORRECTION_EVIDENCE.test(folded),
    voiding: hit.some((f) => f.corrects) && normalised.some((w) => VOID_WORDS.has(w)) && !normalised.some((w) => DELETE_WORDS.has(w) && known(w)) && !CORRECTION_EVIDENCE.test(folded),
    headDestructive: unlockHead && headFamily!.kind === "act",
    removal: removalAt >= 0 && !part,
    unsure,
    laterObjects,
    vagueRemoval: intent && (vagueRemoval || (cliticRemoval ? named && antecedents.size !== 1 : nameless)),
    removalObjects: cliticRemoval ? [...antecedents.values()] : removalObjects,
    genitiveObjects,
    protectedObjects,
    negatedRemoval,
    ...(namedRemoval ? { namedRemoval } : {}),
    unknownVerb,
    negates: words.some((w) => NEGATORS.has(w) || w === "pas") || /\bn['\u2019]\p{L}/iu.test(raw),
    modifiers: [...modifiers],
    // N6: a question, a read or a bare noun phrase about a role ("¿quién es admin?", "list the roles", "editor de
    // facturas") is not a request for one.
    asksAccess: assignsRole || givesAccess || ((ACCESS_WORDS.test(folded) || grantsAccess) && !isQuestion && mode !== "read" && !defaultRead),
    grantsAccess,
    compoundNote: COMPOUND_NOTE.test(folded),
    boundTokens: unlockHead && headFamily!.tokenBound ? [...(headFamily!.tokens ?? [])] : [],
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
    else {
      let prefixed = false;
      if (stem.length >= 4) {
        for (const w of item.words) {
          if (w.startsWith(stem)) { score += 1; prefixed = true; break; }
        }
      }
      // Last resort, and weakest: an input field of the tool ("address" -> update_client).
      if (!prefixed && (item.fieldWords.has(t) || item.fieldWords.has(stem))) score += FIELD_BONUS;
    }
  }
  return score;
}

/**
 * Typos (#385 review round 3: "presupesto", "recuring", "detials"). A query term of six letters or more that no tool's
 * text contains, and no lexicon knows, is read as the one word of the catalogue's text (its ES/EN descriptions) at one
 * edit (insertion, deletion, substitution or swap of two neighbours) when there is exactly one such word; that word is
 * added as a term and, when it is a lexicon noun, as a noun with its translations. Only when another term of the query
 * matches a tool: a lone typo ("invoce") keeps the zero-hit path and its suggestions. Never a verb.
 */
const typoCache = new WeakMap<readonly IndexedTool[], { words: ReadonlySet<string>; text: string }>();
function oneEdit(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}
function withTypos(index: readonly IndexedTool[], query: ParsedQuery): ParsedQuery {
  let cache = typoCache.get(index);
  if (!cache) {
    const words = new Set<string>();
    for (const it of index) for (const w of it.words) if (w.length >= 6 && /^[a-z]+$/.test(w)) words.add(w);
    cache = { words, text: index.map((it) => it.haystack).join(" ") };
    typoCache.set(index, cache);
  }
  const extra: string[] = [];
  const nounsOf = new Map<string, string[]>();
  // A lone typo ("invoce") keeps the zero-hit path and its close-name suggestions.
  if (!query.terms.some((t) => cache!.words.has(t) || (t.length >= 4 && cache!.text.includes(t)))) return query;
  for (const t of query.terms) {
    if (t.length < 6 || !/^[a-z]+$/.test(t) || cache.words.has(t) || cache.text.includes(t) || isDomainWord(t) || FAMILY_WORDS.has(t) || STOPWORDS.has(t)) continue;
    const near = [...cache.words].filter((w) => oneEdit(t, w) && !FAMILY_WORDS.has(w));
    if (near.length !== 1) continue;
    const w = near[0]!;
    const translated = [...lookup(LEXICON, w), ...lookup(USER_LEXICON.synonyms, w)];
    extra.push(w, ...translated);
    if (translated.length > 0) nounsOf.set(t, [w, ...translated].map(singular));
  }
  if (extra.length === 0) return query;
  const fix = (c: readonly string[]) => [...c, ...(nounsOf.get(c[0]!) ?? nounsOf.get(c[0]! + "s") ?? [])];
  return {
    ...query,
    terms: [...query.terms, ...extra.filter((w) => !query.terms.includes(w))],
    nouns: [...new Set([...query.nouns, ...[...nounsOf.values()].flat()])].sort(),
    object: fix(query.object),
    laterObjects: query.laterObjects?.map(fix),
    removalObjects: query.removalObjects?.map(fix),
    protectedObjects: query.protectedObjects?.map(fix),
  };
}

/** Locale-independent: same order on every host. */
function byName(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function searchIndex<T extends DiscoverableTool>(
  index: readonly IndexedTool<T>[],
  query: ParsedQuery,
  group?: string,
  /**
   * The order of the search_tools page (#385). "lower" (Claude): removing tools nobody asked for go down. "general": also,
   * the tool of a removal that this parser reads and main does not goes up to #4. A removal it misreads goes up too
   * ("supprimer la facture est interdit"), so Claude does not have that half. false: no page order (the ENVELOPE reads main's order this way, on `scored`).
   */
  page: false | "lower" | "general" = false,
): SearchOutcome<T> {
  const scope = index.filter((it) => !group || it.tool.group === group);
  // The query without the intent layer (`scored`) ranks exactly as on main: that order bounds the removing tools (ENVELOPE).
  const intent = query.scored !== undefined;
  if (intent) query = withTypos(index, query);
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
    // An id typed after a model word ("modelo 303 del trimestre") names that model's tool over topical neighbours.
    const marked = query.markedIds.filter((id) => item.strongIds.has(id)).length;
    if (strong + weak > 0) { matched.push({ item, score: lexical + strong * 6 + weak * 3 + marked * 4 }); continue; }
    // A model tool for ANOTHER id is never a result, whatever else it matches.
    if (idSet.size > 0 && item.strongIds.size > 0) continue;
    if (query.terms.length === 0) {
      // Browse (no text, no id): everything. With an id and no text only id tools qualified above.
      if (idSet.size === 0) matched.push({ item, score: 0 });
      continue;
    }
    // The verbs a query implies ("clock in" -> attendance) are relevance too, even when no word of the query is in the tool's text.
    const implied = item.nameTokens.some((t) => query.nameTokens.includes(t) || query.nameTokens.includes(singular(t)));
    if (lexical === 0 && !implied) continue;
    // A tax regime we have no tool for: a result must literally mention it, or it is a neighbour.
    if (regimeOut && query.regimes.some((r) => !item.words.has(r))) continue;
    if (regimeOut && !item.tool.unavailable && (item.tool.group === "fiscal" || item.strongIds.size > 0 || item.weakIds.size > 0)) continue;
    // Fit: the verb the tool performs and the nouns its name is about.
    let fit = 0;
    if (item.verb !== undefined) {
      const bound = query.boundTokens ?? [];
      const carriesBound = bound.length === 0 || item.nameTokens.some((t) => bound.includes(t));
      if (query.primary.includes(item.verb) && carriesBound) fit += VERB_BONUS;
      else if (query.secondary.includes(item.verb)) fit += VERB_BONUS / 2;
    }
    // Singular too: the implied token "invoice" must reach list_invoices, not only get_invoice.
    if (item.nameTokens.some((t) => query.nameTokens.includes(t) || query.nameTokens.includes(singular(t)))) fit += TOKEN_BONUS;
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
  // A destructive HEAD acts on the object it names: "cancela la factura del cliente" is never delete_client.
  // Only when that object is a domain noun some tool is about ("echa a Marta del equipo" names a person).
  const isDomain = (c: readonly string[]) => c.some((o) => scope.some((it) => it.subject.includes(o)));
  // A modifier before the noun is not the object (#385): "borra la ultima factura del cliente", "delete the client's
  // old invoice" act on the invoice. When the first noun names no tool, the next non-possessor noun that does is it.
  // Protected nouns (#385 review round 3): the object of a negated verb or of a keep verb is never the target.
  const protectedNouns = new Set((query.protectedObjects ?? []).filter(isDomain).flat());
  const free = (c: readonly string[]) => isDomain(c) && !c.some((o) => protectedNouns.has(o));
  let object: readonly string[] = query.object;
  if (!free(object)) object = query.laterObjects?.find(free) ?? object;
  const objectIsDomain = isDomain(object);
  const aboutObject = (item: IndexedTool<T>) => !query.headDestructive || !objectIsDomain || item.subject.some((s) => object.includes(s));
  // What a removal removes: the first domain noun after the removal verb ("fix the invoice and delete the client"), else
  // the object. A draft with no owner is an invoice's.
  const draft = free(["invoice"]) && query.removalObjects?.some((c) => c.includes("draft"));
  const removed = query.removalObjects?.find(free) ?? (draft ? ["invoice"] : undefined);
  const target = removed ? [...removed] : object;
  // A removing tool about protected nouns only, whoever owns them ("borra el cliente pero no borres EL CONTACTO").
  const protectedTool = (item: IndexedTool<T>) => item.subject.length > 0 && item.subject.every((s, i) => protectedNouns.has(s) || (PARTIES.has(s) && i < item.subject.length - 1));
  const unlocked = (item: IndexedTool<T>) =>
    query.terms.includes(item.name) ||
    (((item.verb !== undefined && query.headPrimary.includes(item.verb)) ||
      item.nameTokens.some((t) => query.headTokens.includes(t))) && coversObject(item) && aboutObject(item));
  const safe = (item: IndexedTool<T>) => item.tool.readOnly || unlocked(item);
  let kept = visible;
  // #385 S3, the two classes of indexTool: REMOVING (permanent_delete, remove_team_member, leave_cancel) and PRIVILEGE
  // (invite_team_member, update_team_member_role). `restricted` is either; a privilege tool is not held back when the
  // query asks for access, a role or a permission in a request (F8/N6: "accountant", "¿quien es admin?" do not).
  const removing = (item: IndexedTool<T>) => item.removing === true;
  const restricted = (item: IndexedTool<T>) => item.removing === true || item.privilege === true;
  // A grant/change of access asked for: the query asks about access and names the tool's action (its verb, or a
  // name token such as "role"): "invite Lucia", "make Ana an admin", "change her role" (not invite_team_member); or it
  // adds someone to the team ("add Laura to the team", N4): invite_team_member. Or it types the tool's exact name.
  const asked = (item: IndexedTool<T>) => item.privilege === true && (query.terms.includes(item.name) || query.asksAccess === true
    && ((item.verb !== undefined && (query.primary.includes(item.verb) || query.headPrimary.includes(item.verb)))
      || item.nameTokens.some((t) => ACCESS_TOKENS.has(t) && nouns.has(t))
      || (query.grantsAccess === true && item.verb === "invite")));
  const held = (item: IndexedTool<T>) => restricted(item) && !asked(item);
  // Move `out` right behind the third match that is not in it (or to the end), keeping both orders. With fewer than
  // three other matches an `out` tool would still sit in the top 3: read-only fillers go in front of it (below); only
  // when there are not enough fillers is it withheld (counted in withheldMutating), so "never in the top 3" holds for
  // short result lists too ("non rimuovere il fornitore").
  const behindThird = (out: (item: IndexedTool<T>) => boolean, floor = -1, toEnd = false, minOthers = 3) => {
    let cut = kept.length - 1;
    if (!toEnd) for (let i = 0, others = 0; i < kept.length; i++) if (!out(kept[i]!.item) && ++others === minOthers) { cut = i; break; }
    cut = Math.max(cut, floor);
    const moved = kept.slice(0, cut + 1).filter((e) => out(e.item));
    if (moved.length > 0) kept = [...kept.slice(0, cut + 1).filter((e) => !out(e.item)), ...moved, ...kept.slice(cut + 1)];
    const others = kept.filter((e) => !out(e.item)).length;
    if (others >= minOthers || others === kept.length) return;
    // Read-only tools of its group (sharing a name token first), then of other groups, fill the places in front, score 0.
    const firstOut = kept.find((e) => out(e.item))!.item;
    const inKept = new Set(kept.map((e) => e.item));
    const near = (it: IndexedTool<T>) => (it.tool.group === firstOut.tool.group ? 0 : 2) + (it.subject.some((t) => firstOut.subject.includes(t)) ? 0 : 1);
    const fill = scope
      .filter((it) => !inKept.has(it) && it.tool.readOnly && (!it.tool.unavailable || query.diagnostic) && !restricted(it) && !out(it))
      .sort((a, b) => near(a) - near(b) || byName(a.tool.name, b.tool.name))
      .slice(0, minOthers - others)
      .map((item) => ({ item, score: 0 }));
    if (fill.length < minOthers - others) { kept = kept.filter((e) => !out(e.item)); return; }
    const at = kept.findIndex((e) => out(e.item));
    kept = [...kept.slice(0, at), ...fill, ...kept.slice(at)];
  };
  // No removal asked (#385 S1), or a correction ("anular o corregir una factura", #331 UP-04): the held tools found in the
  // top 3 move right behind the third other match, so they are #4 and #5 here (N3; the order of the page can put them lower); those below keep their position. A query
  // that is ONLY a noun phrase (bareNoun: "facture", "gamla offerter") lists them after every other match (#385 F7).
  // Without intent: main's own order, which only set apart a correction and a possessor's tools.
  if (!intent && !query.diagnostic) {
    const off = (item: IndexedTool<T>) => removing(item) && (query.correction === true || (query.headDestructive === true && objectIsDomain && !aboutObject(item)));
    const last = query.correction ? kept.length - 1 : kept.map((e) => removing(e.item) && !off(e.item)).lastIndexOf(true);
    kept = [...kept.slice(0, last + 1).filter((e) => !off(e.item)), ...kept.slice(0, last + 1).filter((e) => off(e.item)), ...kept.slice(last + 1)];
  } else if ((!query.removal || query.correction) && !query.unsure && !query.diagnostic && query.terms.length > 0) {
    behindThird(held, -1, query.bareNoun === true);
    // A negated removal (#385 review round 3, N3): the removing tool of the protected object (the one whose subject names
    // the most protected nouns) is held, not lost: when it scores below #5 it is listed at #5.
    let at = -1;
    if (query.negatedRemoval === true) {
      kept.forEach((e, i) => { if (held(e.item) && protectedTool(e.item) && (at < 0 || e.item.subject.length > kept[at]!.item.subject.length)) at = i; });
    }
    if (at > 4) kept = [...kept.slice(0, 4), kept[at]!, ...kept.slice(4, at), ...kept.slice(at + 1)];
  }
  // A removal acts on the object it names (#385 F4): the object's OWN removing tools are those about the target whose
  // whole subject the query names ("delete the client": delete_client, not delete_client_note). A team is its members.
  // When no tool's whole subject is named, its own is the one whose head noun is the target ("quita el dominio":
  // frihet_portal_domain_remove) or the only one about it ("remove the 2 hours I logged": delete_time_entry). Every
  // other removing tool ranks behind the last own tool and behind the third other match: never in the top 3.
  // ponytail: one target per query; "borra la factura del cliente y el presupuesto de Acme" keeps only the first
  // clause's possessor rule. Upgrade to one target per clause if that ever matters.
  let requested = (_: IndexedTool<T>) => false;
  // "borra la factura Y EL CLIENTE": a second object that ends the query.
  const tail = query.words.slice(-3);
  const second = COORDINATORS.has(tail[DETERMINERS.has(tail[1] ?? "") ? 0 : 1] ?? "") ? query.removalObjects?.find((c) => c[0] === singular(tail[2] ?? "")) : undefined;
  if (intent && (query.headDestructive || query.removal) && isDomain(target) && !query.diagnostic) {
    const named = new Set([...nouns, ...target, ...query.covers]);
    if (named.has("team") || named.has("member")) { named.add("team"); named.add("member"); }
    // A credit, debit or delivery note is not a client note (N5): no tool removes it, so no note tool is its own.
    const about = (item: IndexedTool<T>) => removing(item) && item.subject.some((s) => target.includes(s))
      && !(query.compoundNote === true && item.subject.includes("note"));
    const whole = (item: IndexedTool<T>) => about(item) && item.subject.every((s) => named.has(s));
    const anyWhole = kept.some((e) => whole(e.item));
    const aboutTools = new Set(kept.filter((e) => about(e.item)).map((e) => e.item));
    const own = (item: IndexedTool<T>) => (anyWhole ? whole(item) : about(item) && (target.includes(item.subject[item.subject.length - 1]!) || aboutTools.size === 1));
    const lastOwn = kept.map((e) => own(e.item)).lastIndexOf(true);
    const off = (item: IndexedTool<T>) => held(item) && (!own(item) || protectedTool(item));
    if (query.removal && !query.vagueRemoval) requested = (item) => (own(item) || (second !== undefined && removing(item) && item.subject.every((x) => second.includes(x)))) && !protectedTool(item);
    behindThird(off, lastOwn, lastOwn < 0); // no own tool ("anula el pedido de compra"): behind every match
  } else if (intent && query.removal && !query.diagnostic && query.terms.length > 0 && !query.primary.includes("void")) {
    // A removal whose target names no tool ("elimina'l del cataleg"): a removing tool about none of its nouns, or about a
    // protected noun, ranks behind the third other match. Not for a voiding verb: "void the unsent draft" voids an
    // invoice the query need not name (en-147).
    const owns = (s: string) => query.genitiveObjects?.some((c) => c.includes(s)) === true; // "el interlocutor DEL CLIENTE"
    behindThird((item) => held(item) && !query.terms.includes(item.name)
      && (protectedTool(item) || !item.subject.some((s) => nouns.has(s) && !(protectedNouns.has(s) && !owns(s)))));
  }
  // A diagnostic listing ("include:unavailable") skips this and the S3 holds, as on main; only the envelope below bounds it.
  const readFirst = () => {
    if (query.diagnostic || query.terms.length === 0 || kept.length === 0 || safe(kept[0]!.item)) return;
    const firstRead = kept.findIndex(({ item }) => item.tool.readOnly);
    // The best read-only match leads; mutating tools stay behind it. Nothing read-only matched: a mutation the query
    // did not ask for is withheld.
    if (firstRead >= 0) kept = [kept[firstRead]!, ...kept.slice(0, firstRead), ...kept.slice(firstRead + 1)];
    else kept = kept.filter(({ item }) => safe(item));
  };
  readFirst();
  // A removal that names nothing ("get rid of that") never offers a removing tool: which record is unknown.
  // They stay behind five other matches (filled from their group when needed), so the list is not shortened.
  if (query.vagueRemoval && !query.diagnostic) behindThird(restricted, -1, true, 5);
  if (query.voiding && !query.diagnostic && kept.length > 2) {
    // The cancellation of the voided object: the first noun when it is one (\"cancela la factura del cliente\"
    // is the invoice, never the client), else any noun the query names (\"anula la última factura\").
    const removerAbout = (inSet: (s: string) => boolean) => kept.findIndex(({ item }, i) => i > 0 && removing(item)
      && item.subject.length > 0 && item.subject.every(inSet));
    const byObject = removerAbout((s) => object.includes(s));
    const cancelAt = byObject >= 0 ? byObject : removerAbout((s) => nouns.has(s));
    if (cancelAt > 1) kept = [kept[0]!, kept[cancelAt]!, ...kept.slice(1, cancelAt), ...kept.slice(cancelAt + 1)];
  }
  // ENVELOPE (#394 review rounds 8 and 9), the last pass. A removing tool in the top 3, and every one behind it, goes back
  // to the rank main gives it, or stays lower: never higher, whatever the query says, "include:unavailable" included.
  // The one a removal asks for (`requested`) does not rank below main's place either.
  // A privilege tool is bounded the same way: an access word does not say access is asked for ("el pressupost de l'editor",
  // "never use invite_team_member").
  if (intent) {
    const base = searchIndex(index, query.scored!, group).hits.map((e) => e.item.name);
    const main = (item: IndexedTool<T>) => { const at = base.indexOf(item.name); return at < 0 ? Infinity : at; };
    if (kept.some((e, i) => restricted(e.item) && ((i < 3 && (removing(e.item) || main(e.item) > i)) || (requested(e.item) && main(e.item) < 3)))) {
      // The requested tool first, the others behind it, each at main's rank or lower.
      // General page (#385): "supprime la facture" had delete_invoice at #50, off the page, because main does not read
      // "supprime". The tool of the first object asked for is #4 at best instead of last, unless the query `negates`.
      // "supprimer la facture serait une erreur" is read as a request. The tool of an object the query keeps ends up behind
      // it at main's place or lower: "radera offerten och spara fakturan" has delete_invoice at #5 (main: #1).
      const first = page === "general" && query.headDestructive === true && query.negates !== true ? query.removalObjects?.[0] : undefined;
      const lifted = (item: IndexedTool<T>) => first !== undefined && requested(item) && item.subject.every((x) => first.includes(x));
      const bounded = kept.flatMap((e, i) => (restricted(e.item) ? [{ e, at: requested(e.item) && main(e.item) < 3 ? main(e.item) : lifted(e.item) ? Math.min(main(e.item), Math.max(i, 3)) : Math.max(i, main(e.item)), other: requested(e.item) ? 0 : 1 }] : []))
        .sort((a, b) => a.other - b.other || (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
      const floors = new Map<IndexedTool<T>, number>();
      let floor = -1;
      for (const { e, at } of bounded) floors.set(e.item, (floor = Math.max(at, floor + 1)));
      kept = kept.filter((e) => !floors.has(e.item));
      if (floors.get(bounded[0]!.e.item)! > 0) readFirst(); // the tool that led the list goes down
      for (const { e } of bounded) kept.splice(floors.get(e.item)!, 0, e);
      // A list too short to reach the floor gets read-only tools in front, or loses the tool. Nor does a privilege tool
      // nobody asked for take the place a bounded tool leaves ("despide a Laura").
      for (const n of [1, 2, 3]) behindThird((it) => (floors.get(it) ?? -1) >= n || (held(it) && !removing(it)), -1, false, n);
    }
  }
  // Page order (#385): when the query has a head verb we know (`headPrimary`) and does not read as a removal, the
  // removing tools of #4 to #10 move behind ten others. They are never left out: it may ask for a removal in words the
  // parser does not know. Without that verb ("invoice for Acme"; a question whose head verb the parser reads as a write,
  // "can you create an invoice?") or with `unknownVerb`, only the tools of an object that a negated removal protects move,
  // and all of them when the query's removal word is part of a name (`namedRemoval`, #442).
  // A typo close to a removal verb moves nothing (`unsure`, "Por favor Elimna la factura y crea otra"). A negated removal
  // that is a polite request ("can't you delete the invoice?") moves too: a "?" does not tell it from "don't delete the
  // invoice but can you send it?".
  if (page && intent && !query.removal && !query.unsure) {
    const asksElse = query.unknownVerb !== true && query.headPrimary.length > 0;
    // A removal word that is part of a name (#442: "envoie la facture de Delete Studio") asks nothing: they move as well.
    const down = (e: (typeof kept)[number], i: number) => i > 2 && removing(e.item)
      && (asksElse || query.namedRemoval === true || (query.negatedRemoval === true && protectedTool(e.item)));
    const tenth = kept.filter((e, i) => !down(e, i))[9];
    const end = tenth === undefined ? kept.length : kept.indexOf(tenth) + 1;
    kept = [...kept.filter((e, i) => i < end && !down(e, i)), ...kept.filter((e, i) => i < end && down(e, i)), ...kept.slice(end)];
  }
  const keptSet = new Set(kept.map((e) => e.item));
  const withheldMutating = visible.filter((e) => !keptSet.has(e.item)).length;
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
