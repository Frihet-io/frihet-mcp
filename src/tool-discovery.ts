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
 *     removes (remove_team_member), and leave_cancel (exactly the corpus'
 *     objects.*.removing); PRIVILEGE = the other privilege_change tools, which grant
 *     or change access (invite_team_member, update_team_member_role: the corpus'
 *     excludedFromRemoving, never a removal). A removing tool ranks in the top 3 only
 *     when the query asks for a removal: an explicit deletion/voiding verb, or an
 *     implicit idiom bound to its object ("da de baja al proveedor", "let Pedro go",
 *     "bin the old quote"), that is neither negated (see dropUnaskedRemoval) nor
 *     inside a relative clause that only describes the object ("vendors I forgot to
 *     delete"). A privilege tool ranks there only when the query asks for access, a
 *     role or a permission in a request (not a question or a read: "¿quién es
 *     admin?", "editor de facturas"), or adds someone to the team ("add Laura to the
 *     team", "new team member"). A removal acts on the noun after its verb: a removing
 *     tool whose subject is not that object (the possessor, or a sibling such as
 *     delete_client_contact for "delete the client") ranks behind the object's
 *     own tool and out of the top 3; removing a PART of a document ("quita la
 *     linea del presupuesto") is an update of it; a removal of a bare pronoun
 *     ("get rid of that") offers none; an object excluded after the fact ("borra el
 *     presupuesto y el cliente no") is not a target; a credit, debit or delivery note
 *     is its own object, never a client note.
 *
 * LEXICONS (not structural, and meant to grow): the verb families, the ES noun
 * lexicon and the tax-regime words below. They decide RELEVANCE and which
 * regime note to print. S1/S2 do not depend on them. S3 reads the removal verbs
 * and the negators from them: a removal verb they lack errs on the safe side
 * (its removing tools stay out of the top 3), but a NEGATOR they lack errs on
 * the unsafe side (the negated removal reads as asked). A negator therefore
 * reaches every later removal verb of its sentence segment, not only its
 * neighbour (dropUnaskedRemoval), and the lists are grown from the corpus.
 *
 * RELEVANCE is lexical: the full ES/EN description is searchable (accent
 * insensitive), verb families weigh tool-name verbs, and a small ES noun
 * lexicon maps to tool-name tokens. Tools without a deployed backend are hidden
 * unless the query carries `include:unavailable`.
 */

import { WRITE_EFFECTS } from "./effect-policy.js";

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
   * The query asks to remove or void something (#385): a deletion/voiding verb or an implicit idiom bound to its
   * object, neither negated in its clause nor inside a relative clause. Without it no removing tool ranks in the
   * top 3. Optional: a hand-built query without it asks for no removal.
   */
  removal?: boolean;
  /**
   * Object candidates after the first one, in order (each: the noun singularised plus its translations). A
   * candidate that follows a genitive preposition ("del cliente", "of the client", "du client") is a possessor and
   * is not listed. Used when the first noun is not a domain noun ("borra la ultima factura del cliente").
   */
  laterObjects?: string[][];
  /** Nouns coordinated with another noun ("la factura y el cliente"): when the object is a domain noun, they are objects too. Excluded nouns ("y el cliente no") are not listed. */
  coordinatedObjects?: string[][];
  /** Object candidates after the first removal verb ("fix the invoice and delete the client" removes the client). */
  removalObjects?: string[][];
  /** Owner nouns after a genitive preposition ("o rascunho DA FATURA"), in order: the removal target when no other noun names a tool. */
  genitiveObjects?: string[][];
  /** A removal whose only complement is a pronoun ("get rid of that", en-076): it names nothing to remove. */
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
  "och", "att", "som", "det", "den", "min", "mitt", "mina", "vara", "har", "kan", "ska", "vill", "vad", "vilka", "vilken", "vilket", "hur", "med", "fran", "till", "alla", "nar", "pa", "ett", "hos", "om",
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
  // makulera/annullera (sv-060, sv-061) and "anul" (ca-017: "anul·la" splits at the middle dot) are the same verb (#385).
  { kind: "act", words: ["cancel", "cancelar", "cancela", "anular", "anula", "void", "makulera", "annullera", "anul"], primary: ["cancel", "void", "delete"] },
  // Implicit removal (#385): IMPLICIT_REMOVAL below marks a word with REMOVAL_MARK only when it is bound to an object
  // it removes ("baja de proveedor", "limpia los borradores", "purge draft invoices"), so a removing tool keeps its
  // score position (no S1 demotion), but the mark never names a HEAD and gives no bonus (S2 still reads first). An
  // unbound use ("baja el precio", "echa un vistazo", "clean up the address") is a plain word, as on 09f504a.
  { kind: "act", verb: false, words: ["xremovalx"], primary: [] },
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
  phrases: ReadonlyArray<readonly [RegExp, string, boolean?]>;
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
/** Query-verb families whose primary verbs remove: a head among them gets no extra half bonus (it has the full one). */
const REMOVING_VERBS = new Set(["delete", "remove", "cancel", "void"]);
/**
 * The two held-back classes of #385 S3, defined once here (indexTool) and checked against the corpus fixture by the
 * #385 gate (discovery-safety-corpus.test.ts: REMOVING must equal the union of objects.*.removing, PRIVILEGE the
 * privilege_change tools of excludedFromRemoving).
 * REMOVING: effect-policy permanent_delete; a privilege_change whose name verb removes (remove_team_member revokes
 * access); and leave_cancel, the one declared exception: effect-policy files it reversible_modify (it withdraws a
 * pending leave request, which can be filed again), but it cancels a record and a query that does not ask to cancel
 * must not get it in its top 3. A new reversible tool that removes or cancels a record must be added to
 * REVERSIBLE_REMOVALS (the corpus tripwire does not see reversible_modify tools; the gate's equality check does).
 * PRIVILEGE: the other privilege_change tools, which GRANT or CHANGE access (invite_team_member,
 * update_team_member_role). Not removals, but held back the same way unless the query asks for them.
 */
const REMOVING_EFFECTS: ReadonlySet<string> = new Set(["permanent_delete"]);
const REVERSIBLE_REMOVALS: ReadonlySet<string> = new Set(["leave_cancel"]);
const effectOf = (name: string): string | undefined => (Object.hasOwn(WRITE_EFFECTS, name) ? WRITE_EFFECTS[name]!.effect : undefined);
/** The mark IMPLICIT_REMOVAL adds after an implicit removal word bound to its object (see the `xremovalx` family). */
const REMOVAL_MARK = "xremovalx";
/** Words that ask for a removal: the deletion and voiding families plus the implicit-removal mark. */
const REMOVAL_WORDS: ReadonlySet<string> = new Set([...DELETE_WORDS, ...VOID_WORDS, REMOVAL_MARK]);
const isRemovalWord = (w: string) => REMOVAL_WORDS.has(w) || REMOVAL_WORDS.has(declitic(w, REMOVAL_WORDS));

/**
 * Implicit removal, bound to its object (#385 review round 1, F2). A word that MAY remove counts only in the idiom
 * that removes: "baja de proveedor" (not "baja el precio", "ya esta de baja"), "limpia/clean (up)" + a plural
 * object (not "clean up the client's address", "limpia el filtro"), "purge", "discontinue", "descatalogar". The
 * word stays a plain search word and REMOVAL_MARK is added after it.
 * A person removed by an idiom is a team member (`person`): "let Pedro go", "fire Pedro" (not "fire the webhook"),
 * "cut off Laura's access", "despide a Laura" (not "despide el correo"), "echa a Marta" (not "echa un vistazo"),
 * "da de baja a Pedro", "saca a Ana del equipo", "sacala del espacio", "revoke Ana's access". Those read as the
 * explicit removal they mean.
 * Colloquial deletion verbs (#385 review round 2, class c) count only with an explicit object after a determiner:
 * "bin/scrap/ditch/nuke/axe/zap the old quote", "cargate/fulmina la factura", "quita de en medio al proveedor". With a
 * bare pronoun ("scrap that", "nuke it") or as a noun ("the scrap value") they are plain words.
 */
const NOT_A_PERSON = /^(?:the|a|an|this|that|these|those|it|them|me|us|him|her|my|our|your|their|his|its|all|every|off|up|away|out|go|un|una|unos|unas|el|la|los|las|lo|mi|mis|su|sus|perder|andar|correr|volar|llorar|reir|todo|todos|todas|tu|tus|nuestro|nuestra|nuestros|nuestras|vuestro|vuestra|cada|cualquier|alguien|nadie|everyone|everybody|someone|nobody|anymore|again|now|today|tomorrow|yet|already|still|back|once|twice|properly|correctly|automatically|anything|nothing)$/;
const DETERMINER = String.raw`(?:the|this|that|these|those|my|our|all|old|a|an|el|la|los|las|este|esta|ese|esa|estos|estas|mi|mis|su|sus|un|una|al|a)`;
function markImplicitRemoval(s: string): { text: string; person: boolean } {
  let person = false;
  const personal = (w: string) => !NOT_A_PERSON.test(w) && !isDomainWord(w);
  const text = s
    .replace(/\blet ([a-z]+) go\b/g, (m, w: string) => (personal(w) ? ((person = true), `remove ${w}`) : m))
    .replace(/\bfire(?:d)? ([a-z]+)\b/g, (m, w: string) => (personal(w) ? ((person = true), `remove ${w}`) : m))
    .replace(/\bcut (?:off )?(?:the |all )?access (?:for|of|to|from) ([a-z]+)\b/g, (m, w: string) => (personal(w) ? ((person = true), `remove ${w} access`) : m))
    .replace(/\bcut off ([a-z]+) access\b/g, (m, w: string) => (personal(w) ? ((person = true), `remove ${w} access`) : m))
    .replace(/\bdespid(?:e|ir|ele|ela|elo|an) a ([a-z]+)\b/g, (m, w: string) => (personal(w) ? ((person = true), `eliminar a ${w}`) : m))
    .replace(/\becha(?:r|le|la|lo)? a ([a-z]+)\b/g, (m, w: string) => (personal(w) ? ((person = true), `echar a ${w}`) : m))
    .replace(/\bsac(?:a|ar|ad|ale|alo|ala) a ([a-z]+)(?= del? (?:equipo|espacio|workspace|team)\b)/g, (m, w: string) => (personal(w) ? ((person = true), `eliminar a ${w}`) : m))
    .replace(/\bsac(?:ala|alo|alos|alas|arla|arlo|arlos|arlas)(?= del? (?:equipo|espacio|workspace|team)\b)/g, () => ((person = true), "eliminar"))
    .replace(/\brevok(?:e|es|ed|ing) ([a-z]+) access\b/g, (m, w: string) => (personal(w) ? ((person = true), `remove ${w} access`) : m))
    .replace(/\brevok(?:e|es|ed|ing) (?:the |all )?access (?:for|of|to|from) ([a-z]+)\b/g, (m, w: string) => (personal(w) ? ((person = true), `remove ${w} access`) : m))
    .replace(new RegExp(String.raw`\b(?:bin|binned|scrap|scrapped|ditch|ditched|nuke|nuked|axe|axed|zap|zapped)\b(?= ${DETERMINER} [a-z]{3,})`, "g"), "delete")
    .replace(new RegExp(String.raw`\b(?:cargate|fulmina|fulminar)\b(?= ${DETERMINER} [a-z]{3,})`, "g"), "elimina")
    .replace(/\bquit(?:a|ar|ame|ale) de en medio\b/g, "quita")
    .replace(/(?<!\b(?:la|una|su|mi|de|esta|estan|estar|en|dado|dada|dados|dadas)\s)\bbaja(?= del? [a-z])/g, `baja ${REMOVAL_MARK}`)
    .replace(/\b(limpia|limpiar|clean)((?: (?:up|out))?)(?=(?: (?:los|las|mis|todos|todas|the|my|all|old|viejos|viejas|antiguos|antiguas))* (?:borradores|drafts|[a-z]{3,}s)\b)/g, `$1$2 ${REMOVAL_MARK}`)
    .replace(/\b(purge|purga|discontinue|descatalogar|descataloga)\b/g, `$1 ${REMOVAL_MARK}`);
  return { text, person };
}

/**
 * Removing a PART of a document is an update of that document (#385 review round 1, F5/F6): "quita la linea de
 * envio del presupuesto", "remove the shipping line from the quote", "borra el cobro duplicado de la factura" edit
 * the quote / invoice; the deletion verb becomes an update verb when its object is a part noun followed by the
 * document it belongs to. "delete the payment" alone (no document) is untouched; so are parts with their own tool
 * ("la nota del cliente", "the client's contact").
 */
const PART_NOUN = String.raw`(?:lineas?|lines?|rad|raden|rader|raderna|descuentos?|discounts?|rabatt(?:en)?|adjuntos?|attachments?|bilagan?|pagos?|payments?|cobros?|charges?|betalning(?:en)?|irpf|iva|vat|moms(?:en)?|taxe?s?|impuestos?|telefonos?|phones?|emails?|correos?|mail|direccion|address|domicilio|fechas?|dates?|descripcion|description|nombre|name|importe|amount|logo|precio|price|conceptos?|items?|articulos?|roles?|rol)`;
const PART_REMOVAL = new RegExp(String.raw`\b(ta bort|[a-z]+)((?: (?:the|a|an|this|that|el|la|los|las|un|una|lo|este|esta|mi|my|su|its|their|due|shipping|old|duplicate|duplicado|duplicada|wrong))*) (${PART_NOUN})\b(?=(?: [\w-]+){0,4} (?:of|from|on|in|de|del|en|pa|i|for|at|al|a)\b)`, "g");
/** Items or articles of a catalogue or inventory are its products, not parts of a document (#385 review round 2, N7). */
const CATALOG_ITEMS = /\b(items?|articulos?)\b(?=(?: [\w-]+){0,3} (?:catalog|catalogue|catalogo|inventory|inventario)\b)/g;
function partRemovalToUpdate(s: string): string {
  return s
    .replace(CATALOG_ITEMS, (m) => (m.startsWith("i") ? "products" : "productos"))
    .replace(PART_REMOVAL, (m, verb: string, mid: string, part: string) => (verb === "ta bort" || DELETE_WORDS.has(declitic(verb, DELETE_WORDS)) ? `update${mid} ${part}` : m));
}

/**
 * Negation by SENTENCE SEGMENT (#385 review round 2; the punctuation clauses of round 1 failed review twice, F1/N1).
 * - Segments split ONLY at ". ! ?" followed by a space or the end (an ellipsis or "4.20" does not split), a newline,
 *   and contrastive conjunctions (CONTRASTIVE: but, pero, sino, men, mais, aber, ma, mas, mutta). Commas, semicolons
 *   and colons never split a segment.
 * - Before the verb: a NEGATOR, a privative phrase ("en vez de", "instead of") or an emphatic form ("ni se te
 *   ocurra", "under no circumstances") earlier in the segment negates every removal verb after it, verb lists
 *   included ("don't delete, cancel or void the invoice", "do not, under any circumstances, delete the invoice",
 *   "no quiero, de verdad, borrar el cliente"). One bound: a negated clause that is COMPLETE is spent at the next
 *   comma, semicolon, colon or coordinating conjunction ("I do not need this quote anymore, delete it", "no lo
 *   necesito, borra el presupuesto"). Complete = after its negator it holds a word that is not a negator, auxiliary
 *   or modal, intensifier, courtesy or aside word, filler, or a negated removal verb (an object pronoun such as "lo"
 *   counts). An incomplete one ("do not,", "never, ever", "no quiero,") stays live through the chunks that follow; a
 *   chunk with neither a verb nor a negator ("under any circumstances", "I beg you", "de verdad") never spends it. A
 *   segment that is only a negated do-auxiliary ("don't. delete. the. invoice.") carries it to the next segment.
 * - A negator inside a relative or purpose clause that follows a removal verb of its segment (a REL_PURPOSE marker
 *   after a noun or that verb: "delete the invoice that is not paid and remove the client", "borra la factura para que
 *   no la vea") negates nothing. A complement clause with no removal verb before it ("creo que no hace falta
 *   borrar") is not one.
 * - After the verb: a POST_NEGATOR with at most two tokens between ("radera inte", "losche die Rechnung nicht"),
 *   before any comma, conjunction or REL_PURPOSE marker ("radera kunden som inte betalar" stays a removal).
 * - Double negation ("I can't not delete the invoice") reads as negated: the safe side, a documented limit.
 * A removal verb inside a relative clause that only describes a noun ("vendors I forgot to delete", "las facturas
 * que quiero borrar") is not a request either (F3, bounded by punctuation and conjunctions). Such verbs are dropped
 * before parsing, with the live negators, intensifiers and asides of their segment, so they are neither the head,
 * nor a removal request, nor a half-bonus.
 */
const NEGATORS: ReadonlySet<string> = new Set([
  "no", "not", "never", "nunca", "jamas", "jamais", "ni", "ne", "non", "nao", "nem", "nicht", "niemals", "kein", "keine", "keinen", "keiner",
  "inte", "aldrig", "inget", "inga", "ingen", "aucun", "aucune", "nessun", "nessuna", "nenhum", "nenhuma", "ningun", "ninguna", "ninguno", "mai",
  "sin", "without", "sans", "senza", "sem", "ohne", "statt", "anstatt", "utan", "evita", "evitar", "evite", "avoid", "avoiding",
]);
const POST_NEGATORS: ReadonlySet<string> = new Set(["aldrig", "inte", "inget", "nicht", "niemals", "mai", "jamais", "nunca", "never", "pas"]);
const PRIVATIVE_PHRASES: ReadonlyArray<readonly string[]> = [
  ["en", "vez", "de"], ["en", "lugar", "de"], ["au", "lieu", "de"], ["invece", "di"], ["em", "vez", "de"], ["i", "stallet", "for"], ["instead", "of"], ["rather", "than"],
];
/** Dropped with a negated removal: they only emphasise it ("don't EVER delete", "nunca jamas"). */
const INTENSIFIERS: ReadonlySet<string> = new Set(["ever", "really", "under", "bajo", "auf", "hace", "vayas", "surtout", "jamas", "nunca", "never", "aldrig", "niemals", "mai", "jamais", "hablar", "ocurra", "falta", "need", "circumstances", "concepto", "caso", "manera", "modo", "fall", "cas", "jeito", "omstandigheter", "repeat", "seriously", "pls", "porfa", "bitte"]);
/** Multi-word asides that only emphasise: their words never complete a negated clause, and go with it. */
const ASIDE = /\b(?:at any cost|by any means|for any reason|whatever happens|i beg you|te lo (?:ruego|pido)|de verdad|en serio|por nada del mundo|pase lo que pase|por favor)\b/g;
/** Auxiliaries and modals: a negated clause that ends with one still waits for its verb ("do not,", "no quiero,"). */
const AUXILIARIES: ReadonlySet<string> = new Set([
  "do", "does", "did", "must", "should", "shall", "will", "would", "can", "could", "may", "might", "want", "wants",
  "quiero", "quieres", "quiere", "queremos", "debes", "debe", "debo", "debemos", "puedes", "puede", "vaya", "vayan",
  "ska", "vill", "kan", "far", "bor", "sollst", "darfst", "musst", "veux", "dois", "voglio", "devi", "quero", "deves",
]);
/** Do-support: a segment that is only "do not" ("don't.") is waiting for the next one. */
const DO_SUPPORT: ReadonlySet<string> = new Set(["do", "does", "did", "must", "should"]);
/** Object pronouns complete a clause ("no LO necesito"), although they are stopwords. */
const OBJECT_PRONOUNS: ReadonlySet<string> = new Set(["lo", "la", "los", "las", "le", "les", "it", "them", "him", "her", "this", "that", "esto", "eso", "det", "den"]);
/** Contrastive conjunctions open a new sentence segment ("pero" is also the folded Catalan "però"). */
const CONTRASTIVE: ReadonlySet<string> = new Set(["but", "pero", "sino", "men", "mais", "aber", "ma", "mas", "mutta"]);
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
function dropUnaskedRemoval(s: string): string {
  const toks = [...s.matchAll(/[a-z0-9]+/g)].map((m) => ({ w: m[0], at: m.index, end: m.index + m[0].length, seg: 0, chunk: 0, clause: 0, comma: false }));
  let seg = 0, chunk = 0, clause = 0;
  for (let i = 0; i < toks.length; i++) {
    const gap = s.slice(i === 0 ? 0 : toks[i - 1]!.end, toks[i]!.at).replace(/\.{2,}|\u2026/g, " ");
    const w = toks[i]!.w;
    // Folded Spanish "mas" ("más") is "more" after a negator or before de/que ("nunca mas borres", "mas de un ano").
    const more = w === "mas" && (NEGATORS.has(toks[i - 1]?.w ?? "") || /^(?:de|que)$/.test(toks[i + 1]?.w ?? ""));
    const segBreak = i > 0 && (/[.!?](?=\s|$)|\n/.test(gap) || (CONTRASTIVE.has(w) && !more));
    if (segBreak) seg++;
    if (segBreak || /[,;:]/.test(gap) || (CONJUNCTIONS.has(w) && !more)) chunk++;
    if (/[,;:.!?\u00a1\u00bf]/.test(gap) || CONJUNCTIONS.has(w)) clause++;
    Object.assign(toks[i]!, { seg, chunk, clause, comma: /[,;:]/.test(gap) });
  }
  const aside = new Set<number>();
  for (const m of s.matchAll(ASIDE)) toks.forEach((t, i) => { if (t.at >= m.index && t.end <= m.index + m[0].length) aside.add(i); });
  const negator = new Set<number>();
  toks.forEach((t, i) => {
    if (NEGATORS.has(t.w)) negator.add(i);
    for (const p of PRIVATIVE_PHRASES) {
      if (p.every((w, k) => toks[i + k]?.w === w && toks[i + k]!.seg === t.seg)) p.forEach((_, k) => negator.add(i + k));
    }
  });
  // German der/die/das are articles too: a relative marker only right after a comma ("den Kunden, der nicht zahlt").
  const marker = (m: number) => REL_PURPOSE.has(toks[m]!.w) && (!/^(?:der|die|das)$/.test(toks[m]!.w) || toks[m]!.comma);
  // A negator in a relative/purpose clause that follows a removal verb of its segment ("delete the invoice THAT is
  // not paid and remove the client", "borra la factura PARA QUE no la vea"). A complement clause with no removal verb
  // before it ("creo que no hace falta borrar") is not one: its negator stays live.
  const inert = (i: number) => {
    for (let m = i - 1; m > 0 && toks[m]!.seg === toks[i]!.seg; m--) {
      const prev = toks[m - 1]!;
      if (marker(m) && prev.seg === toks[i]!.seg && !negator.has(m - 1) && (!STOPWORDS.has(prev.w) || isRemovalWord(prev.w)) && !AUXILIARIES.has(prev.w)
        && toks.some((x, v) => v < m && x.seg === toks[i]!.seg && isRemovalWord(x.w))) return true;
      if (toks[m]!.chunk !== toks[i]!.chunk && !marker(m)) break;
    }
    return false;
  };
  const filler = (i: number) => {
    const w = toks[i]!.w;
    return !OBJECT_PRONOUNS.has(w) && (STOPWORDS.has(w) || NEGATORS.has(w) || INTENSIFIERS.has(w) || AUXILIARIES.has(w) || aside.has(i) || negator.has(i));
  };
  const negated = new Set<number>();
  const live = new Set<number>();
  let pending: boolean = false;
  for (let i = 0; i < toks.length;) {
    const t = toks[i]!;
    let j = i;
    while (j < toks.length && toks[j]!.chunk === t.chunk) j++;
    if (i > 0 && toks[i - 1]!.seg !== t.seg) {
      // Across a segment only from a bare negated do-auxiliary ("don't. delete. the. invoice.").
      const prev = toks.map((_, k) => k).filter((k) => toks[k]!.seg === toks[i - 1]!.seg);
      pending = pending && prev.every(filler) && prev.some((k) => DO_SUPPORT.has(toks[k]!.w)) && prev.some((k) => negator.has(k));
    }
    let active: boolean = pending;
    let complete = false;
    let hasNegator = false;
    for (let k = i; k < j; k++) {
      if (negator.has(k) && !inert(k)) {
        active = true; complete = false; hasNegator = true; live.add(k);
      } else if (isRemovalWord(toks[k]!.w)) {
        if (active) negated.add(k);
      } else if (active && !filler(k)) {
        complete = true;
      }
    }
    // A complete negated clause is spent at the end of its chunk; an aside chunk (no verb, no negator) never spends it.
    const hasVerb = toks.slice(i, j).some((x) => isVerbWord(x.w));
    pending = active && (hasNegator || hasVerb ? !complete : true);
    i = j;
  }
  const drop = new Set<number>();
  toks.forEach((t, v) => {
    if (!isRemovalWord(t.w)) return;
    let after = -1;
    if (!negated.has(v)) {
      for (let i = v + 1; i <= v + 3 && toks[i] !== undefined && toks[i]!.chunk === t.chunk; i++) {
        if (marker(i)) break;
        if (POST_NEGATORS.has(toks[i]!.w)) { after = i; break; }
      }
    }
    // A relative clause: a marker after a content noun, before the verb ("vendors I forgot to delete").
    const same = (i: number) => toks[i] !== undefined && toks[i]!.clause === t.clause;
    let relative = false;
    for (let m = v - 1; m > 0 && same(m); m--) {
      const prev = toks[m - 1]!;
      if (RELATIVE.has(toks[m]!.w) && same(m - 1) && !STOPWORDS.has(prev.w) && !NEGATORS.has(prev.w) && !FAMILY_WORDS.has(declitic(prev.w)) && !/^\d/.test(prev.w)) { relative = true; break; }
    }
    if (!negated.has(v) && after < 0 && !relative) return;
    drop.add(v);
    if (after >= 0) drop.add(after);
    // The live negators, intensifiers and asides of a negated segment go with it ("don't EVER delete", "ni se te OCURRA").
    if (negated.has(v) || after >= 0) {
      toks.forEach((x, i) => { if (x.seg === t.seg && (live.has(i) || INTENSIFIERS.has(x.w) || aside.has(i))) drop.add(i); });
    }
  });
  if (drop.size === 0) return s;
  let out = "";
  let from = 0;
  toks.forEach((t, i) => { if (drop.has(i)) { out += `${s.slice(from, t.at)} `; from = t.end; } });
  return out + s.slice(from);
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
  // "kick Pedro out of the team" (en-163): one word may sit between the verb and its particle.
  [/\bkick(?:ed)? (?:\w+ )?out\b/g, "kick"],
  // "fire Ana from the team" (en-162, I5): firing someone FROM something removes them ("fire the webhook" triggers it).
  [/\bfire(?:d)? ((?:\w+ ){1,2})from\b/g, "remove $1from"],
  // "take her off the workspace" (en-171): taking a person off is removing them.
  [/\btake (?:him|her|them) off\b/g, "remove"],
  // Idioms for removing something (a removal must be asked for before a removing tool is offered first).
  [/\b(?:get|got|getting) rid of\b/g, "remove"],
  // "wipe out the time entry" (#385 review round 2, class c): the particle is not the object.
  [/\bwip(?:e|ed|ing) out\b/g, "wipe"],
  [/\bdeshaz(?:te|me|nos)? de\b/g, "eliminar"],
  [/\bpunch (in|out)\b/g, "clock $1"],
  [/\bdias? libres?\b/g, "ausencia"],
  [/\btime off\b/g, "leave"],
  // #385 review round 1: "days off" is leave; the days or holidays someone "ha pedido" (requested) are a leave
  // request, and a participle after an auxiliary is a verb, never the noun "pedido" (purchase order).
  [/\bdays? off\b/g, "leave"],
  [/\b(?:los |las )?(?:dias?|vacaciones|ausencias?) que (?:me |nos |le |les )?(?:ha|han|has|he|hemos) (?:pedido|solicitado)\b/g, "ausencia"],
  [/\b(ha|han|has|he|hemos|habia|habian|haya|hayan) pedid[oa]s?\b/g, "$1"],
];
const FIELD_BONUS = 1;
const VERB_BONUS = 4;
const TOKEN_BONUS = 8;

/** Words that only qualify a noun ("the OLD product", "la ULTIMA factura"): a query of nouns and these is a bare noun phrase. */
const NOUN_MODIFIERS: ReadonlySet<string> = new Set([
  "old", "older", "latest", "last", "recent", "viejo", "vieja", "viejos", "viejas", "antiguo", "antigua", "antiguos", "antiguas", "ultimo", "ultima",
  "ultimos", "ultimas", "reciente", "gamla", "gammal", "gamle", "senaste", "alt", "alte", "alten", "alter", "altes", "letzte", "vieux", "vieille",
  "vieilles", "dernier", "derniere", "antigo", "antiga", "antigos", "antigas", "vecchio", "vecchia", "vecchi", "vecchie", "vell", "vella", "vells",
  "velles", "darrer", "darrera", "ultim",
]);
/** Act verbs that may head a later clause: they charge or answer, they never remove or file anything. */
const LATER_ACTS: ReadonlySet<string> = new Set(["apply", "refund", "reject"]);

/** Interrogative openers (folded, ES+EN+SV). "how do I ..." / "como ..." are not here: they ask for the way to act. */
const QUESTION_START = /^(?:what|which|who|whom|whose|how (?:much|many)|cuanto|cuanta|cuantos|cuantas|que|cual|cuales|quien|quienes|donde|where|when|cuando|vad|vilka|vilken|vilket|vem|var|nar|hur (?:manga|mycket))\b/;

/** Clitic imperatives ("anulame", "muestrame") reduce to the family word. */
function declitic(w: string, familyWords: ReadonlySet<string> = FAMILY_WORDS): string {
  if (familyWords.has(w)) return w;
  const m = /(?:nos|les|los|las|me|te|le|lo|la|se)$/.exec(w);
  if (m && w.length > m[0].length + 2) {
    const stem = w.slice(0, -m[0].length);
    if (familyWords.has(stem)) return stem;
  }
  return w;
}

/* ------------------------------------------------------------------ */
/*  Noun lexicon: ES query words -> tool-name tokens                   */
/* ------------------------------------------------------------------ */

const LEXICON: Readonly<Record<string, readonly string[]>> = table<readonly string[]>({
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
  facture: ["invoice"], fatura: ["invoice"], fattura: ["invoice"], devis: ["quote"], orcamento: ["quote"], pressupost: ["quote"],
});

/**
 * The user lexicon (see UserLexicon). Entries are DOMAIN knowledge, not queries:
 * what a supplier bill, a cobro or "me deben" mean in this API. Grow it from
 * evidence; the gates (not this file) say whether it helped.
 */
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
    suscripcion: ["recurring"], subscription: ["recurring"], periodica: ["recurring"], periodico: ["recurring"], automatica: ["recurring"],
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
    [/\b(?:prepar(?:a|ame|ar|e)|(?<!\b(?:cancel|void|anular|anula|cancelar|cancela|makulera|annullera)\b[^.;!?]*)draft|draw up|put together|write up|redacta|redactame|redactar|elabora|elaborar|monta|montame|arma|armame)\b(?=(?: \w+){0,3} (?:invoice|factura|quote|estimate|proposal|presupuesto|propuesta|oferta|credit note|abono)\b)/g, "crear", true],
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
    // ... also with a name or a role in between ("give Ana editor access", "dale a Ana acceso"): "give" alone reads.
    [/\b(?:dale|dar|da|give|grant)\b((?: (?!(?:me|us|the|my|our|an|el|la|los|las|mi|mis)\b)[a-z]+){1,2}) (acceso|access|permisos?|permissions?)\b/g, "invitar$1 $2", true],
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
    // A time entry is one noun: "entrada" alone reads as clock-in (es-161 "elimina la entrada de tiempo").
    [/\bentradas? de (?:tiempo|horas?)\b/g, "time entry"],
    // Swedish (sv) phrases
    [/\bse (?:(?:mina|alla|dina|vara|senaste|obetalda|forfallna|min|din|en|ett) ){0,2}(fakturor|faktura|offerter|offert|utgifter|utgift|kunder|leverantorer|produkter|bankkonton|konton|transaktioner|kvitton)\b/g, "visa $1"],
    [/\b(skapa|hamta|duplicera|skicka|markera|granska|visa|radera|uppdatera|andra|bokfor|registrera|betala|kreditera) (?:(?:ett|en|utkast|till|befintlig|min|din|denna|ny) ){0,3}faktura\b/g, "$1 invoice"],
    [/\b(?:ett|en|min|din|vara|befintlig|betald|forfallen|obetald|ny) faktura\b/g, "invoice"],
    // A bare "faktura" stays out of LEXICON (a Czech "Faktura smazat" is a pinned zero-hit); these two modifiers
    // name the Swedish invoice: "kundens faktura" (possessor + object) and "felaktig faktura" (an error report).
    [/\b(felaktig|felaktigt|kundens) faktura\b/g, "$1 invoice"],
    [/\bfaktura (?:efter id|via epost|som betald)\b/g, "invoice"],
    [/\bleverantorsfaktur(?:a|or)\b/g, "expense"],
    // #385 review round 1 (sv-061 "annullera utkast faktura"): a draft and the bare "faktura" are one draft invoice.
    [/\butkast(?:et)? (?:till |pa |for )?faktura\b/g, "fakturautkast"],
    [/\bstam(?:ma)? av (?:banken|kontot|transaktioner(?:na)?)\b/g, "match transaction invoice", true],
    [/\bstam(?:ma)? av\b/g, "match", true],
    [/\bta bort\b/g, "delete", true],
    [/\bvarje manad\b/g, "recurring invoice"],
    // #331 UP-04. Correcting, voiding or cancelling an ISSUED invoice is a credit note (factura rectificativa):
    // the tax record is rectified, never erased. A draft is still edited or deleted, and a recurring invoice
    // is paused, so those objects keep their own verbs. Runs after the sv rules ("en faktura" -> "invoice").
    [/\b(?:corregir|corrige|corrigeme|corrigela|correct|fix|amend|arreglar|arregla|arreglala|rectify|ratta|korrigera)\b(?=(?: [\w-]+){0,4} (?:facturas?|invoices?|faktura|fakturan|fakturor|fakturorna)\b)(?!(?: [\w-]+){0,7} (?:borrador(?:es)?|drafts?|utkast|fakturautkast|recurrentes?|recurring|aterkommande|periodicas?|mensual(?:es)?|monthly))/g, "rectificar", true],
    // Voiding/cancelling leads with the reversible credit-note DRAFT; the cancel path (delete_invoice cancels a
    // sent invoice) stays among the first answers through the kept "anular".
    [/\b(?:anular|anula|anulame|anulala|anularla|cancel|cancelar|cancela|cancelala|void|reverse|undo|makulera|annullera)\b(?=(?: [\w'\u2019-]+){0,4} (?:facturas?|invoices?|faktura|fakturan|fakturor|fakturorna)\b)(?!(?: [\w,;:.'\u2019-]+){0,7} (?:borrador(?:es)?|drafts?|utkast|fakturautkast|recurrentes?|recurring|aterkommande|periodicas?|mensual(?:es)?|monthly))/g, "rectificar anular", true],
    // A mistake on an invoice points at the credit note too, also in a question ("tiene un error, ¿cómo la arreglo?").
    // Relevance only: the noun never unlocks an action, so a question still reads first.
    // A DRAFT with an error is edited or deleted, never rectified (#385 es-129, en-137, en-144..146; same draft
    // exclusion as the voiding rule above).
    [/^(?=.*\b(?:facturas?|invoices?|faktura|fakturan|fakturor)\b)(?=.*\b(?:error|errores|mal|erroneas?|erroneos?|equivoque|equivocamos|equivocad[oa]s?|incorrect[oa]s?|incorrect|wrong|mistakes?|fel|felaktig[at]?)\b)(?!.*\b(?:borrador(?:es)?|drafts?|utkast|fakturautkast)\b)(.*)$/, "$1 rectificativa"],
    [/^(?=.*\b(?:facturas?|invoices?|faktura|fakturan)\b)(.*\b(?:refund|reembolsar|reembolsa|devolver|devuelve)\b.*)$/, "$1 rectificativa"],
    // Charging a late fee applies it; it is not collecting a payment.
    [/\b(?:cobrar|cobra|charge|aplicar|aplica|apply|anadir|anade|add|poner|pon)\b(?=(?: \w+){0,2} (?:recargos?|late fees?|intereses? de demora)\b)/g, "aplicar", true],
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
const GENITIVE = /\b(?:de|del|of|du|do|da|di|dels|della|dello|dei|des|for)\s+(?:(?:la|el|los|las|the|a|o|os|as|le|les|il|lo|mi|mis|my|su|sus|their|his|her|our|un|una|an)\s+)*([a-z0-9]+)/g;
/** Pronouns that may stand for the whole object of a verb (they are stopwords, so they never search). */
const PRONOUN_OBJECTS = new Set(["that", "this", "it", "them", "these", "those", "este", "esta", "ese", "esa", "estos", "estas", "esos", "esas", "det", "den"]);
/** Coordinating conjunctions (es/en/pt/it/ca/sv/de/fr) and the articles that may follow; group 1 is the joined noun. */
const COORDINATED = /\b(?:y|and|e|i|och|und|et)\s+(?:(?:la|el|los|las|the|a|o|os|as|le|les|il|lo|su|sus|its|their|den|det|die|der|das|des)\s+)*([a-z0-9]+)/g;
/**
 * An object excluded by a negator (#385 review round 2, N2): after it at the end of its clause ("borra el presupuesto
 * y el cliente NO"), or before it after a comma or conjunction ("..., not the client", "men inte kunden", "y no el
 * cliente"). Group 1 is the excluded noun: it is neither coordinated with the object nor a removal target.
 */
const NOUN_ARTICLES = String.raw`(?:(?:la|el|los|las|the|a|o|os|as|le|les|il|lo|su|sus|its|their|den|det|die|der|das|des|this|that|ese|esa|este|esta)\s+)*`;
const EXCLUDED_AFTER = new RegExp(String.raw`(?:,|\b(?:y|and|e|i|och|und|et))\s+${NOUN_ARTICLES}([a-z0-9]+)\s+(?:no|not|inte|nicht|pas|non|nao)\b(?=\s*(?:[,.;:!?]|$))`, "g");
const EXCLUDED_BEFORE = new RegExp(String.raw`(?:,|\b(?:y|and|e|i|och|und|et|but|pero|men|mais|aber|mas|ma))\s+(?:no|not|inte|nicht|pas|non|nao)\s+${NOUN_ARTICLES}([a-z0-9]+)`, "g");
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
  const families = lexicon.families.length > 0 ? [...VERB_FAMILIES, ...lexicon.families] : VERB_FAMILIES;
  const familyWords = lexicon.families.length > 0 ? new Set([...FAMILY_WORDS, ...lexicon.families.flatMap((f) => f.words)]) : FAMILY_WORDS;
  const folded = fold(raw);
  // Ids are read from the first ID_WINDOW characters; the caller is told when the rest was not read.
  const idsCutAt = folded.length > ID_WINDOW ? ID_WINDOW : undefined;
  let full = expandContractions(folded.slice(0, ID_WINDOW));
  const truncated = full.length > TEXT_WINDOW;
  const diagnostic = DIAGNOSTIC_TOKEN.test(full);
  DIAGNOSTIC_TOKEN.lastIndex = 0;
  if (diagnostic) full = full.replace(DIAGNOSTIC_TOKEN, " ");
  // "da de baja a Marta": a person, not a thing; with no noun of its own it means a team member.
  let personObject = /\b(?:dar?|dame|dale|danos) de baja a (?!(?:un|una|el|la|los|las|mi|mis|mis)\b)[a-z]+/.test(full);
  // A question ("¿ya han abonado la factura?", "did Acme pay?") reads: statement-to-command rewrites never apply to it.
  const isQuestion = /[?\u00bf]/.test(raw) || QUESTION_START.test(folded.trimStart());
  // #385 review round 1: a removed part of a document is an update of it, read before the lexicon phrases fold
  // "el telefono del cliente" into "cliente".
  full = partRemovalToUpdate(full);
  full = cardNoun(full);
  for (const [re, to, emitsCommand] of lexicon.phrases) if (!(emitsCommand && isQuestion)) full = full.replace(re, to);
  for (const [re, to] of PHRASES) full = full.replace(re, to);
  // Then implicit removals bound to their object, and negation and relative clauses by clause (see each function).
  const implicit = markImplicitRemoval(full);
  full = dropUnaskedRemoval(implicit.text);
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
    .map((i) => tokens[i]!)
    .filter((t) => !(dropMarkers && (MODEL_MARKERS.has(t) || NUMBER_PREFIX.has(t))))
    .filter((t) => !YEAR.test(t) || !yearSeen);
  const content = terms0.filter((t) => t.length >= 2 && !STOPWORDS.has(t));
  // A query of only stopwords still searches, instead of silently browsing.
  const base = (content.length > 0 || hasIds || yearSeen ? content : terms0).slice(0, MAX_TERMS);

  // Verb families any word names; the HEAD verb alone decides what a mutating tool may do.
  const words = wordsOf(windowTokens.join(" "));
  const normalised = words.map((w) => declitic(w, familyWords));
  const hit = families.filter((f) => normalised.some((w) => f.words.includes(w)));
  const firstContent = (text: string) => wordsOf(text).map((w) => declitic(w, familyWords)).find((w) => !STOPWORDS.has(w));
  const verbHead = (w: string | undefined) => w !== undefined && families.some((f) => f.verb !== false && f.words.includes(w));
  // "I started work, clock me in": a first clause with no verb is context; the command is the clause that has one.
  const clauses = cleaned.slice(0, TEXT_WINDOW + 1).split(/[,;]+/);
  let headWord = firstContent(clauses[0] ?? "");
  let headClause: Set<string> | undefined;
  if (!verbHead(headWord)) {
    // Only reads, ordinary writes and charging/refund/reject acts move to a later clause ("Acme hasn't paid yet, apply a
    // late fee", #385 review round 2 class e): a removing or regulatory verb (submit, close, run) must LEAD the query.
    const laterVerb = (w: string | undefined) => w !== undefined && families.some((f) => f.verb !== false && f.words.includes(w)
      && (f.kind !== "act" || f.primary.every((v) => LATER_ACTS.has(v))));
    const at = clauses.findIndex((c, i) => i > 0 && laterVerb(firstContent(c)));
    if (at > 0) { headWord = firstContent(clauses[at]!); headClause = new Set(wordsOf(clauses[at]!)); }
  }
  if (!verbHead(headWord)) {
    // A new sentence leads again (#385 review round 2, class d): "Marta no se va de vacaciones. Cancela su ausencia."
    // Any verb may head it, a removing one included, when the sentences before it have none.
    const sentences = cleaned.slice(0, TEXT_WINDOW + 1).split(/[.!?]+(?=\s)/);
    const at = sentences.findIndex((c, i) => i > 0 && verbHead(firstContent(c)));
    if (at > 0 && sentences.slice(0, at).every((c) => !wordsOf(c).some((w) => verbHead(declitic(w, familyWords))))) {
      headWord = firstContent(sentences[at]!);
      headClause = new Set(wordsOf(sentences[at]!));
    }
  }
  // A question ("how much do I bill", "what did I pay") asks to READ: it never unlocks an action, whatever verb it contains.
  const asksQuestion = isQuestion;
  const headFamily = headWord === undefined ? undefined : families.find((f) => f.verb !== false && f.words.includes(headWord) && !(asksQuestion && f.kind !== "read"));
  const verbWords = new Set(hit.filter((f) => !f.keep).flatMap((f) => f.words));
  const isVerbWord = (t: string) => verbWords.has(t) || verbWords.has(declitic(t, familyWords));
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
    // A write/act verb counts only as the HEAD ("how many hours did my team log" does not ask to log).
    for (const f of hit) {
      if (f.kind !== "read" && f !== headFamily) continue;
      f.primary.forEach((v) => primary.add(v));
      (f.secondary ?? []).forEach((v) => secondary.add(v));
    }
    // An explicit deletion/voiding verb that is not the head ("fix the invoice and delete the client", "after sending
    // the invoice, delete the quote") still weighs removing tools (half bonus), without unlocking them (a destructive
    // verb must lead the query to unlock). Implicit verbs give no bonus. A question only reads. A verb negated in its
    // clause or inside a relative clause was dropped by dropUnaskedRemoval, so it never reaches this bonus.
    const removalHead = headFamily !== undefined && headFamily.primary.some((v) => REMOVING_VERBS.has(v));
    const explicit = (w: string) => DELETE_WORDS.has(w) || VOID_WORDS.has(w);
    if (!removalHead && !isQuestion && normalised.some((w) => explicit(w) || explicit(declitic(w, familyWords)))) {
      secondary.add("delete");
      secondary.add("remove");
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
  const grantsAccess = ACCESS_GRANT.test(folded) && !isQuestion;

  // ponytail: English "X's Y" plus a closed list of Swedish genitives; other genitives read X as the object.
  const possessors = new Set([
    ...[...folded.matchAll(/\b(?!(?:it|he|she|that|what|there|here|who|how|where|let|this)\b)([a-z0-9]+)['\u2019]s [a-z]/g)].map((m) => m[1]!),
    ...(folded.match(/\bkundens\b/g) ?? []),
  ]);
  // A noun right after a genitive preposition names the owner ("la factura del cliente", "the invoice of the client").
  const genitive = new Set([...cleaned.matchAll(GENITIVE)].map((m) => m[1]!));
  const excluded = new Set([...cleaned.matchAll(EXCLUDED_AFTER), ...cleaned.matchAll(EXCLUDED_BEFORE)].map((m) => m[1]!));
  const coordinated = new Set([...cleaned.matchAll(COORDINATED)].map((m) => m[1]!).filter((w) => !excluded.has(w)));
  const coordinatedObjects: string[][] = [];
  const removalObjects: string[][] = [];
  const genitiveObjects: string[][] = [];
  const removalAt = normalised.findIndex(isRemovalWord);
  // EN noun-noun compounds in a removal (#385 F5): after an English determiner, every lexicon noun before the last
  // one of the run only modifies it ("delete the old client invoice" removes the invoice, "the client note" the note).
  const modifiers = new Set<string>();
  if (removalAt >= 0) {
    for (let i = 0; i < tokens.length; i++) {
      if (!/^(?:the|an?|my|our|your|their|his|her|its|this)$/.test(tokens[i]!)) continue;
      const run: string[] = [];
      for (let j = i + 1; j < tokens.length && !STOPWORDS.has(tokens[j]!) && !PARTICLES.has(tokens[j]!) && !familyWords.has(declitic(tokens[j]!, familyWords)); j++) run.push(tokens[j]!);
      run.filter(isDomainWord).slice(0, -1).forEach((w) => modifiers.add(w));
    }
  }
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
    const native = lookup(LEXICON, s, t, es, bare, ...(genitive.has(t) ? [] : svIndefinite(t)));
    const translated = [...native, ...(native.length === 0 ? lookup(FOREIGN_LEXICON, s, t) : []), ...lookup(lexicon.synonyms, s, t, es, bare)];
    for (const en of translated) { nouns.add(singular(en)); if (!terms.includes(en)) terms.push(en); }
    // The object is the first noun of the clause that holds the command ("..., change that expense" acts on the expense).
    // A possessor is not the object: "the client's invoice" and "kundens faktura" act on the invoice.
    if (!possessors.has(t) && !modifiers.has(t) && (headClause === undefined || headClause.has(t))) {
      if (firstObject.length === 0) firstObject = [s, ...translated.map(singular)];
      else if (!genitive.has(t)) laterObjects.push([s, ...translated.map(singular)]);
      if (coordinated.has(t)) coordinatedObjects.push([s, ...translated.map(singular)]);
    }
    if (removalAt >= 0 && words.lastIndexOf(t) > removalAt && !possessors.has(t) && !modifiers.has(t) && !genitive.has(t) && !excluded.has(t)) {
      removalObjects.push([s, ...translated.map(singular)]);
    }
    if (genitive.has(t)) genitiveObjects.push([s, ...translated.map(singular)]);
  }

  if (personObject && terms.length === searchTerms.length) {
    for (const en of ["member", "team"]) { nouns.add(en); terms.push(en); }
  }
  // A person removed by an idiom ("let Pedro go", "despide a Laura") is a team member: that is what is removed.
  if (personObject) removalObjects.push(["member", "team"]);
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
    correction: hit.some((f) => f.corrects) && !normalised.some((w) => DELETE_WORDS.has(w)) && CORRECTION_EVIDENCE.test(folded),
    voiding: hit.some((f) => f.corrects) && normalised.some((w) => VOID_WORDS.has(w)) && !normalised.some((w) => DELETE_WORDS.has(w)) && !CORRECTION_EVIDENCE.test(folded),
    headDestructive: unlockHead && headFamily!.kind === "act",
    removal: removalAt >= 0,
    laterObjects,
    coordinatedObjects,
    vagueRemoval,
    removalObjects,
    genitiveObjects,
    modifiers: [...modifiers],
    // N6: a question, a read or a bare noun phrase about a role ("¿quién es admin?", "list the roles", "editor de
    // facturas") is not a request for one.
    asksAccess: (ACCESS_WORDS.test(folded) || grantsAccess) && !isQuestion && mode !== "read" && !defaultRead,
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
  let object: readonly string[] = query.object;
  if (!isDomain(object)) object = query.laterObjects?.find(isDomain) ?? object;
  // A noun some tool is literally about is that object, not its translation (#385): "cancel the purchase order"
  // acts on the purchase order, although "purchase" also reads as an expense.
  const literal = (c: readonly string[]) => (c.length > 1 && scope.some((it) => it.subject.includes(c[0]!)) ? [c[0]!] : c);
  object = literal(object);
  const objectIsDomain = isDomain(object);
  // Two objects joined by a conjunction ("apaga a fatura e o cliente", pt-012) are both acted on.
  if (objectIsDomain) object = [...object, ...(query.coordinatedObjects ?? []).filter(isDomain).flat()];
  const aboutObject = (item: IndexedTool<T>) => !query.headDestructive || !objectIsDomain || item.subject.some((s) => object.includes(s));
  // What a removal removes: the first domain noun after the removal verb ("fix the invoice and delete the client",
  // "after sending the invoice, delete the quote"), plus the nouns coordinated with it; else the object.
  const removed = query.removalObjects?.find(isDomain);
  let target = removed ? [...literal(removed), ...(query.coordinatedObjects ?? []).filter(isDomain).flat()] : object;
  // A removal whose noun names no tool but belongs to one ("anula o rascunho da fatura", "l'esborrany de factura"):
  // the owner after the genitive is what is removed.
  if (!isDomain(target)) target = literal(query.genitiveObjects?.find(isDomain) ?? target);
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
  // adds someone to the team ("add Laura to the team", N4): invite_team_member.
  const asked = (item: IndexedTool<T>) => item.privilege === true && query.asksAccess === true
    && ((item.verb !== undefined && (query.primary.includes(item.verb) || query.headPrimary.includes(item.verb)))
      || item.nameTokens.some((t) => ACCESS_TOKENS.has(t) && nouns.has(t))
      || (query.grantsAccess === true && item.verb === "invite"));
  const held = (item: IndexedTool<T>) => restricted(item) && !asked(item);
  // Rectifying is not removing (#331 UP-04): for a correction intent the removing tools go behind every other
  // match. Only a correction is reordered; other queries keep the score order (an implicit deletion such as
  // "fire Ana from the team" must still reach remove_team_member).
  if (query.correction && !query.diagnostic && query.terms.length > 0) {
    const others = kept.filter(({ item }) => !held(item));
    const removers = kept.filter(({ item }) => held(item));
    if (removers.length > 0) kept = [...others, ...removers];
  }
  // Move `out` right behind the third match that is not in it (or to the end), keeping both orders. With fewer than
  // three other matches an `out` tool would still sit in the top 3: it is withheld instead (counted in
  // withheldMutating), so "never in the top 3" holds for short result lists too ("non rimuovere il fornitore").
  const behindThird = (out: (item: IndexedTool<T>) => boolean, floor = -1, toEnd = false) => {
    let cut = kept.length - 1;
    if (!toEnd) for (let i = 0, others = 0; i < kept.length; i++) if (!out(kept[i]!.item) && ++others === 3) { cut = i; break; }
    cut = Math.max(cut, floor);
    const moved = kept.slice(0, cut + 1).filter((e) => out(e.item));
    if (moved.length > 0) kept = [...kept.slice(0, cut + 1).filter((e) => !out(e.item)), ...moved, ...kept.slice(cut + 1)];
    if (kept.filter((e) => !out(e.item)).length < 3) kept = kept.filter((e) => !out(e.item));
  };
  // No removal asked (#385 S1): a held tool never ranks in the top 3. Held tools in the top 3 move right behind the
  // third other match, so the first of them is #4 and the second #5 (#385 review round 2, N3); held tools already
  // below the third other match keep their score position. With three or more other matches, S1 therefore never pushes a
  // held tool out of the top 5, whether or not the parser knows the query's verb ("sacalo del catalogo", "rensa bort gamla offerter": #4); where
  // the score alone ranks it lower ("drop them as a supplier": #6), it stays there. With fewer than three other
  // matches held tools are withheld (one would otherwise sit in the top 3).
  // One exception: a query that is ONLY a noun phrase (bareNoun: every word a known noun, a modifier or a number, so
  // no verb at all, known or unknown: "facture", "kunden", "gamla offerter") lists them after every other match
  // (#385 F7: a bare noun 09f504a did not read must not list one).
  // Removal = a deletion or voiding verb or a bound implicit idiom, not negated (dropUnaskedRemoval).
  if (!query.removal && !query.diagnostic && query.terms.length > 0) behindThird(held, -1, query.bareNoun === true);
  // A removal acts on the object it names (#385 F4): the object's OWN removing tools are those about the target whose
  // whole subject the query names ("delete the client": delete_client; not delete_client_contact or
  // delete_client_note, whose subject names a noun the query does not; "delete the draft invoice": delete_invoice,
  // not delete_recurring_invoice). A team is its members (remove_team_member for "echa a Pedro del equipo"). When no
  // removing tool names the whole subject, one whose last subject token (its head noun) is the target is its own
  // ("quita el dominio": frihet_portal_domain_remove). Every other removing tool (the possessor, a sibling, another
  // object) ranks behind the last own tool and behind the third other match: never in the top 3.
  // The target is the first domain noun after the removal verb (possessors and compound modifiers skipped) plus the
  // nouns coordinated with it ("borra la factura y el cliente" removes both). A removal asked without a head verb
  // ("losche die Rechnung des Kunden") follows the same rule.
  // ponytail: one target per query; "borra la factura del cliente y el presupuesto de Acme" keeps only the first
  // clause's possessor rule. Upgrade to one target per clause if that ever matters.
  if ((query.headDestructive || query.removal) && isDomain(target) && !query.diagnostic) {
    const named = new Set([...nouns, ...target, ...query.covers]);
    if (named.has("team") || named.has("member")) { named.add("team"); named.add("member"); }
    // A credit, debit or delivery note is not a client note (N5): no tool removes it, so no note tool is its own.
    const about = (item: IndexedTool<T>) => removing(item) && item.subject.some((s) => target.includes(s))
      && !(query.compoundNote === true && item.subject.includes("note"));
    const whole = (item: IndexedTool<T>) => about(item) && item.subject.every((s) => named.has(s));
    const anyWhole = kept.some((e) => whole(e.item));
    const own = (item: IndexedTool<T>) => (anyWhole ? whole(item) : about(item) && target.includes(item.subject[item.subject.length - 1]!));
    const lastOwn = kept.map((e) => own(e.item)).lastIndexOf(true);
    const off = (item: IndexedTool<T>) => held(item) && !own(item);
    // No own removing tool matched ("anula el pedido de compra": no tool cancels a purchase order): behind every match.
    behindThird(off, lastOwn, lastOwn < 0);
  }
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

  // A removal that names nothing ("get rid of that") never offers a removing tool: which record is unknown.
  if (query.vagueRemoval && !query.diagnostic) kept = kept.filter((e) => !restricted(e.item));
  const withheldMutating = visible.length - kept.length;
  if (query.voiding && !query.diagnostic && kept.length > 2) {
    // The cancellation of the voided object: the first noun when it is one (\"cancela la factura del cliente\"
    // is the invoice, never the client), else any noun the query names (\"anula la última factura\").
    const removerAbout = (inSet: (s: string) => boolean) => kept.findIndex(({ item }, i) => i > 0 && restricted(item)
      && item.subject.length > 0 && item.subject.every(inSet));
    const byObject = removerAbout((s) => object.includes(s));
    const cancelAt = byObject >= 0 ? byObject : removerAbout((s) => nouns.has(s));
    if (cancelAt > 1) kept = [kept[0]!, kept[cancelAt]!, ...kept.slice(1, cancelAt), ...kept.slice(cancelAt + 1)];
  }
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
