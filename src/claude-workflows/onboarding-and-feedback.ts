import { OAUTH_CALLBACK_VERIFIED_EMAIL_REQUIRED } from "../oauth-callback-errors.js";
import { REDACTED, redactPolicyOutput } from "../redaction.js";

export const SUPPORTED_CLAUDE_WORKFLOW_LOCALES = [
  "es",
  "en",
  "sv",
  "de",
  "fr",
  "it",
  "pt",
  "nl",
  "pl",
  "da",
  "no",
  "fi",
  "cs",
  "ro",
  "hu",
  "el",
  "ca",
] as const;

export type ClaudeWorkflowLocale = (typeof SUPPORTED_CLAUDE_WORKFLOW_LOCALES)[number];

export type FirstConnectionState =
  | "unauthenticated_oauth"
  | "unverified_account"
  | "forbidden_scope_or_admission"
  | "workspace_unselected"
  | "empty_workspace_ready"
  | "active_workspace_ready"
  | "workspace_ready_count_unknown"
  | "workspace_mismatch"
  | "upstream_unavailable";

export const FIRST_UTILITY_READ_ONLY_TOOL_PRIORITY = [
  "get_business_context",
  "get_monthly_summary",
  "list_invoices",
  "review_today",
] as const;

export type RecommendedFirstUtilityTool =
  (typeof FIRST_UTILITY_READ_ONLY_TOOL_PRIORITY)[number];

export interface ClaudeFirstConnectionProbe {
  readonly oauthAuthenticated: boolean;
  readonly httpStatus?: number;
  /**
   * The `error` text of a failed OAuth callback response (the 403 body). Only the exact
   * `OAUTH_CALLBACK_VERIFIED_EMAIL_REQUIRED` text is recognized: no token exists at that
   * point, so the real probe also has `oauthAuthenticated: false`.
   */
  readonly oauthCallbackError?: string | null;
  /**
   * The probe got no HTTP response at all (DNS/connection failure or timeout);
   * `httpStatus: 0` means the same. Any non-nullish value is treated as an outage,
   * but only after the local facts (authentication, workspace) have been checked:
   * those do not depend on a response. `null`/`undefined` mean no transport failure.
   */
  readonly transportFailure?: "network_error" | "timeout";
  readonly selectedWorkspaceId?: string | null;
  /**
   * Workspace the user meant to connect. When present and different from
   * `selectedWorkspaceId` the diagnosis is `workspace_mismatch`; a non-string value
   * cannot be compared, so it is also a mismatch (unknown). `null`, `undefined` and a
   * blank string mean no stated intent. Identifiers are only compared, never echoed.
   */
  readonly intendedWorkspaceId?: string | null;
  readonly exposedTools: readonly string[];
  /**
   * Absent, negative, fractional or non-finite counts mean "unknown", never empty or active;
   * so does any count that arrives with an unclassified non-2xx `httpStatus`.
   */
  readonly invoiceCount?: number;
  readonly locale?: string;
}

export interface ClaudeFirstConnectionDiagnosis {
  readonly state: FirstConnectionState;
  readonly locale: ClaudeWorkflowLocale;
  readonly readyForFirstCall: boolean;
  readonly asksForApiKeyInChat: false;
  readonly authMethod: "oauth";
  readonly recommendedFirstTool: RecommendedFirstUtilityTool | null;
  readonly availableCandidateTools: readonly RecommendedFirstUtilityTool[];
  readonly workspaceStatus: "unselected" | "mismatch" | "empty" | "active" | "unknown";
  readonly summary: string;
  readonly recoveryStep: string;
}

// #352 states added after the 17-locale dictionaries shipped. Only es/en carry copy
// for them; every other locale falls back to the English text (see `copyFor`).
type ExtendedState =
  | "unverified_account"
  | "workspace_ready_count_unknown"
  | "workspace_mismatch";
type LocaleDictionary = Record<Exclude<FirstConnectionState, ExtendedState>, string>;
type ExtendedDictionary = Record<ExtendedState, string>;

const EXTENDED_STATE_SUMMARY: Record<"es" | "en", ExtendedDictionary> = {
  es: {
    unverified_account:
      "Frihet no pudo completar la conexión porque el correo de la cuenta aún no está verificado.",
    workspace_ready_count_unknown:
      "Tu espacio de trabajo de Frihet está conectado, pero no se pudo comprobar si tiene facturas; no se asume ni vacío ni activo.",
    workspace_mismatch:
      "La conexión apunta a un espacio de trabajo de Frihet distinto del que querías usar.",
  },
  en: {
    unverified_account:
      "Frihet could not finish connecting because the account email address is not verified yet.",
    workspace_ready_count_unknown:
      "Your Frihet workspace is connected, but whether it has invoices could not be checked; it is treated as neither empty nor active.",
    workspace_mismatch:
      "The connection points at a different Frihet workspace than the one you intended to use.",
  },
};

const EXTENDED_STATE_RECOVERY: Record<"es" | "en", ExtendedDictionary> = {
  es: {
    unverified_account:
      "Verifica tu correo en Frihet y después vuelve a conectar el conector de Frihet en Claude.",
    workspace_ready_count_unknown:
      "Ejecuta una consulta de solo lectura del contexto de la empresa para ver el estado real.",
    workspace_mismatch:
      "No ejecutes herramientas todavía: abre los ajustes del conector de Frihet en Claude y elige el espacio de trabajo correcto; nunca pegues credenciales en el chat.",
  },
  en: {
    unverified_account:
      "Verify your email address in Frihet, then reconnect the Frihet connector in Claude.",
    workspace_ready_count_unknown:
      "Run a read-only company-context check to see the real state.",
    workspace_mismatch:
      "Do not run tools yet: open the Frihet connector settings in Claude and pick the intended workspace; never paste credentials in the chat.",
  },
};

function copyFor(
  base: Record<ClaudeWorkflowLocale, LocaleDictionary>,
  extended: Record<"es" | "en", ExtendedDictionary>,
  locale: ClaudeWorkflowLocale,
  state: FirstConnectionState,
): string {
  if (
    state === "unverified_account" ||
    state === "workspace_ready_count_unknown" ||
    state === "workspace_mismatch"
  ) {
    return extended[locale === "es" ? "es" : "en"][state];
  }
  return base[locale][state];
}

const SUPPORTED_LOCALE_SET: ReadonlySet<string> = new Set(
  SUPPORTED_CLAUDE_WORKFLOW_LOCALES,
);

const CLAUDE_WORKFLOW_COPY: Record<ClaudeWorkflowLocale, LocaleDictionary> = {
  es: {
    unauthenticated_oauth:
      "La conexión con Frihet requiere iniciar sesión mediante OAuth en Claude.",
    forbidden_scope_or_admission:
      "Tu sesión OAuth es válida, pero el acceso fue denegado (403) por permisos de espacio de trabajo, alcance o admisión.",
    workspace_unselected:
      "Sesión OAuth conectada, pero todavía no hay ningún espacio de trabajo de Frihet seleccionado.",
    empty_workspace_ready:
      "Tu espacio de trabajo de Frihet está conectado y listo, pero aún no tiene facturas registradas.",
    active_workspace_ready:
      "Tu espacio de trabajo de Frihet está conectado, activo y listo para consultas de solo lectura.",
    upstream_unavailable:
      "El servicio de Frihet no está disponible temporalmente para completar el diagnóstico.",
  },
  en: {
    unauthenticated_oauth:
      "Your Frihet connection is not authenticated via Claude OAuth yet or the session expired.",
    forbidden_scope_or_admission:
      "OAuth is connected, but access was denied (403) due to workspace permissions, scope, or admission rules.",
    workspace_unselected:
      "OAuth is connected, but no Frihet workspace has been selected yet.",
    empty_workspace_ready:
      "Your Frihet workspace is connected and ready, with zero invoices recorded so far.",
    active_workspace_ready:
      "Your Frihet workspace is connected, active, and ready for read-only inspection.",
    upstream_unavailable:
      "The Frihet upstream service is temporarily unavailable.",
  },
  sv: {
    unauthenticated_oauth:
      "Din Frihet-anslutning är inte autentiserad via Claude OAuth ännu eller så har sessionen löpt ut.",
    forbidden_scope_or_admission:
      "OAuth är ansluten, men åtkomst nekades (403) på grund av behörigheter, scope eller tillträdesregler.",
    workspace_unselected:
      "OAuth är ansluten, men ingen Frihet-arbetsyta är vald ännu.",
    empty_workspace_ready:
      "Din Frihet-arbetsyta är ansluten och redo, men har inga registrerade fakturor ännu.",
    active_workspace_ready:
      "Din Frihet-arbetsyta är ansluten, aktiv och redo för skrivskyddad överblick.",
    upstream_unavailable:
      "Frihet-tjänsten är tillfälligt otillgänglig.",
  },
  de: {
    unauthenticated_oauth:
      "Deine Frihet-Verbindung ist noch nicht über Claude OAuth authentifiziert oder die Sitzung ist abgelaufen.",
    forbidden_scope_or_admission:
      "OAuth ist verbunden, aber der Zugriff wurde (403) wegen fehlender Berechtigungen, Scopes oder Zulassungsregeln verweigert.",
    workspace_unselected:
      "OAuth ist verbunden, aber es ist noch kein Frihet-Arbeitsbereich ausgewählt.",
    empty_workspace_ready:
      "Dein Frihet-Arbeitsbereich ist verbunden und einsatzbereit, enthält aber noch keine Rechnungen.",
    active_workspace_ready:
      "Dein Frihet-Arbeitsbereich ist verbunden, aktiv und bereit für schreibgeschützte Abfragen.",
    upstream_unavailable:
      "Der Frihet-Dienst ist vorübergehend nicht erreichbar.",
  },
  fr: {
    unauthenticated_oauth:
      "Votre connexion Frihet n'est pas encore authentifiée via Claude OAuth ou la session a expiré.",
    forbidden_scope_or_admission:
      "OAuth est connecté, mais l'accès a été refusé (403) en raison des autorisations, des scopes ou de l'admission.",
    workspace_unselected:
      "OAuth est connecté, mais aucun espace de travail Frihet n'est encore sélectionné.",
    empty_workspace_ready:
      "Votre espace de travail Frihet est connecté et prêt, sans facture enregistrée pour le moment.",
    active_workspace_ready:
      "Votre espace de travail Frihet est connecté, actif et prêt pour une consultation en lecture seule.",
    upstream_unavailable:
      "Le service Frihet est temporairement indisponible.",
  },
  it: {
    unauthenticated_oauth:
      "La connessione a Frihet non è ancora autenticata tramite Claude OAuth oppure la sessione è scaduta.",
    forbidden_scope_or_admission:
      "OAuth è connesso, ma l'accesso è stato negato (403) per permessi dell'area di lavoro, scope o ammissione.",
    workspace_unselected:
      "OAuth è connesso, ma non è ancora stata selezionata alcuna area di lavoro Frihet.",
    empty_workspace_ready:
      "La tua area di lavoro Frihet è connessa e pronta, con zero fatture registrate finora.",
    active_workspace_ready:
      "La tua area di lavoro Frihet è connessa, attiva e pronta per la consultazione in sola lettura.",
    upstream_unavailable:
      "Il servizio Frihet è temporaneamente non disponibile.",
  },
  pt: {
    unauthenticated_oauth:
      "A sua ligação ao Frihet ainda não está autenticada via Claude OAuth ou a sessão expirou.",
    forbidden_scope_or_admission:
      "OAuth está ligado, mas o acesso foi negado (403) devido a permissões, âmbitos ou regras de admissão.",
    workspace_unselected:
      "OAuth está ligado, mas ainda não foi selecionado nenhum espaço de trabalho Frihet.",
    empty_workspace_ready:
      "O seu espaço de trabalho Frihet está ligado e pronto, ainda sem faturas registadas.",
    active_workspace_ready:
      "O seu espaço de trabalho Frihet está ligado, ativo e pronto para consulta só de leitura.",
    upstream_unavailable:
      "O serviço Frihet está temporariamente indisponível.",
  },
  nl: {
    unauthenticated_oauth:
      "Je Frihet-koppeling is nog niet geverifieerd via Claude OAuth of de sessie is verlopen.",
    forbidden_scope_or_admission:
      "OAuth is verbonden, maar toegang is geweigerd (403) door werkruimterechten, scopes of toegangsregels.",
    workspace_unselected:
      "OAuth is verbonden, maar er is nog geen Frihet-werkruimte geselecteerd.",
    empty_workspace_ready:
      "Je Frihet-werkruimte is verbonden en klaar, maar bevat nog geen facturen.",
    active_workspace_ready:
      "Je Frihet-werkruimte is verbonden, actief en klaar voor alleen-lezen controle.",
    upstream_unavailable:
      "De Frihet-service is tijdelijk niet beschikbaar.",
  },
  pl: {
    unauthenticated_oauth:
      "Połączenie z Frihet nie jest jeszcze uwierzytelnione przez Claude OAuth lub sesja wygasła.",
    forbidden_scope_or_admission:
      "OAuth jest połączony, ale odmówiono dostępu (403) z powodu uprawnień obszaru roboczego, zakresów lub reguł dostępu.",
    workspace_unselected:
      "OAuth jest połączony, ale nie wybrano jeszcze żadnego obszaru roboczego Frihet.",
    empty_workspace_ready:
      "Twój obszar roboczy Frihet jest połączony i gotowy, ale nie ma jeszcze żadnych faktur.",
    active_workspace_ready:
      "Twój obszar roboczy Frihet jest połączony, aktywny i gotowy do odczytu danych.",
    upstream_unavailable:
      "Usługa Frihet jest tymczasowo niedostępna.",
  },
  da: {
    unauthenticated_oauth:
      "Din Frihet-forbindelse er endnu ikke godkendt via Claude OAuth, eller sessionen er udløbet.",
    forbidden_scope_or_admission:
      "OAuth er forbundet, men adgang blev nægtet (403) på grund af rettigheder, scopes eller adgangsregler.",
    workspace_unselected:
      "OAuth er forbundet, men der er endnu ikke valgt noget Frihet-arbejdsområde.",
    empty_workspace_ready:
      "Dit Frihet-arbejdsområde er forbundet og klar, uden registrerede fakturaer endnu.",
    active_workspace_ready:
      "Dit Frihet-arbejdsområde er forbundet, aktivt og klar til skrivebeskyttet opslag.",
    upstream_unavailable:
      "Frihet-tjenesten er midlertidigt utilgængelig.",
  },
  no: {
    unauthenticated_oauth:
      "Frihet-tilkoblingen din er ennå ikke autentisert via Claude OAuth, eller økten har utløpt.",
    forbidden_scope_or_admission:
      "OAuth er tilkoblet, men tilgang ble avslått (403) på grunn av arbeidsområderettigheter, scopes eller adgangsregler.",
    workspace_unselected:
      "OAuth er tilkoblet, men inget Frihet-arbeidsområde er valgt ennå.",
    empty_workspace_ready:
      "Frihet-arbeidsområdet ditt er tilkoblet og klart, uten registrerte fakturaer ennå.",
    active_workspace_ready:
      "Frihet-arbeidsområdet ditt er tilkoblet, aktivt og klart for skrivebeskyttet visning.",
    upstream_unavailable:
      "Frihet-tjenesten er midlertidig utilgjengelig.",
  },
  fi: {
    unauthenticated_oauth:
      "Frihet-yhteyttä ei ole vielä todennettu Claude OAuthin kautta tai istunto on vanhentunut.",
    forbidden_scope_or_admission:
      "OAuth on yhdistetty, mutta pääsy estettiin (403) työtilan käyttöoikeuksien, laajuuksien tai pääsyvaatimusten vuoksi.",
    workspace_unselected:
      "OAuth on yhdistetty, mutta Frihet-työtilaa ei ole vielä valittu.",
    empty_workspace_ready:
      "Frihet-työtilasi on yhdistetty ja valmis, eikä laskuja ole vielä kirjattu.",
    active_workspace_ready:
      "Frihet-työtilasi on yhdistetty, aktiivinen ja valmis vain luku -tarkasteluun.",
    upstream_unavailable:
      "Frihet-palvelu ei ole tilapäisesti käytettävissä.",
  },
  cs: {
    unauthenticated_oauth:
      "Připojení k Frihet zatím není ověřeno přes Claude OAuth nebo platnost relace vypršela.",
    forbidden_scope_or_admission:
      "OAuth je připojeno, ale přístup byl odepřen (403) kvůli oprávněním pracovního prostoru, rozsahům nebo pravidlům přístupu.",
    workspace_unselected:
      "OAuth je připojeno, ale zatím není vybrán žádný pracovní prostor Frihet.",
    empty_workspace_ready:
      "Váš pracovní prostor Frihet je připojen a připraven, zatím bez evidovaných faktur.",
    active_workspace_ready:
      "Váš pracovní prostor Frihet je připojen, aktivní a připraven ke čtení dat.",
    upstream_unavailable:
      "Služba Frihet je dočasně nedostupná.",
  },
  ro: {
    unauthenticated_oauth:
      "Conexiunea Frihet nu este încă autentificată prin Claude OAuth sau sesiunea a expirat.",
    forbidden_scope_or_admission:
      "OAuth este conectat, dar accesul a fost refuzat (403) din cauza permisiunilor spațiului de lucru, a scopurilor sau a regulilor de acces.",
    workspace_unselected:
      "OAuth este conectat, dar nu a fost selectat încă niciun spațiu de lucru Frihet.",
    empty_workspace_ready:
      "Spațiul tău de lucru Frihet este conectat și pregătit, fără facturi înregistrate până acum.",
    active_workspace_ready:
      "Spațiul tău de lucru Frihet este conectat, activ și pregătit pentru consultare în mod citire.",
    upstream_unavailable:
      "Serviciul Frihet este temporar indisponibil.",
  },
  hu: {
    unauthenticated_oauth:
      "A Frihet-kapcsolat még nincs hitelesítve a Claude OAuth segítségével, vagy a munkamenet lejárt.",
    forbidden_scope_or_admission:
      "Az OAuth csatlakoztatva van, de a hozzáférés megtagadva (403) munkaterületi jogosultság, hatókör vagy hozzáférési szabály miatt.",
    workspace_unselected:
      "Az OAuth csatlakoztatva van, de még nincs kiválasztva Frihet-munkaterület.",
    empty_workspace_ready:
      "A Frihet-munkaterületed csatlakoztatva van és készen áll, egyelőre rögzített számlák nélkül.",
    active_workspace_ready:
      "A Frihet-munkaterületed csatlakoztatva van, aktív és készen áll a csak olvasási műveletekre.",
    upstream_unavailable:
      "A Frihet szolgáltatás átmenetileg nem érhető el.",
  },
  el: {
    unauthenticated_oauth:
      "Η σύνδεση με το Frihet δεν έχει επαληθευτεί ακόμη μέσω Claude OAuth ή η συνεδρία έληξε.",
    forbidden_scope_or_admission:
      "Το OAuth είναι συνδεδεμένο, αλλά η πρόσβαση απορρίφθηκε (403) λόγω δικαιωμάτων χώρου εργασίας, εμβέλειας ή κανόνων αποδοχής.",
    workspace_unselected:
      "Το OAuth είναι συνδεδεμένο, αλλά δεν έχει επιλεγεί ακόμη χώρος εργασίας Frihet.",
    empty_workspace_ready:
      "Ο χώρος εργασίας Frihet είναι συνδεδεμένος και έτοιμος, χωρίς καταχωρημένα τιμολόγια ακόμη.",
    active_workspace_ready:
      "Ο χώρος εργασίας Frihet είναι συνδεδεμένος, ενεργός και έτοιμος για ανάγνωση δεδομένων.",
    upstream_unavailable:
      "Η υπηρεσία Frihet δεν είναι προσωρινά διαθέσιμη.",
  },
  ca: {
    unauthenticated_oauth:
      "La connexió amb Frihet encara no està autenticada mitjançant Claude OAuth o la sessió ha caducat.",
    forbidden_scope_or_admission:
      "OAuth està connectat, però s'ha denegat l'accés (403) pels permisos de l'espai de treball, l'abast o les regles d'admissió.",
    workspace_unselected:
      "OAuth està connectat, però encara no s'ha seleccionat cap espai de treball de Frihet.",
    empty_workspace_ready:
      "El teu espai de treball de Frihet està connectat i llest, encara sense factures registrades.",
    active_workspace_ready:
      "El teu espai de treball de Frihet està connectat, actiu i llest per a consultes de només lectura.",
    upstream_unavailable:
      "El servei de Frihet no està disponible temporalment.",
  },
};

const CLAUDE_RECOVERY_STEPS: Record<ClaudeWorkflowLocale, LocaleDictionary> = {
  es: {
    unauthenticated_oauth:
      "Abre la configuración del conector de Frihet en Claude e inicia sesión con OAuth; no pegues credenciales en el chat.",
    forbidden_scope_or_admission:
      "Verifica tu rol en el espacio de trabajo y vuelve a autorizar los permisos OAuth solicitados en el conector de Claude.",
    workspace_unselected:
      "Selecciona tu empresa o espacio de trabajo activo de Frihet en el flujo de conexión OAuth antes de consultar datos.",
    empty_workspace_ready:
      "Ejecuta primero una comprobación de solo lectura del contexto fiscal del negocio.",
    active_workspace_ready:
      "Comienza con una lectura segura de contexto o resumen mensual.",
    upstream_unavailable:
      "Espera unos segundos y vuelve a intentarlo; tus credenciales OAuth siguen intactas.",
  },
  en: {
    unauthenticated_oauth:
      "Open the Frihet connector settings in Claude and sign in with OAuth; never paste credentials into chat.",
    forbidden_scope_or_admission:
      "Confirm your workspace role and re-authorize the required OAuth scopes in Claude connector settings.",
    workspace_unselected:
      "Select an active Frihet workspace during OAuth authorization before running workspace tools.",
    empty_workspace_ready:
      "Run a read-only business context check first to verify fiscal defaults.",
    active_workspace_ready:
      "Start with a safe read-only business or monthly overview.",
    upstream_unavailable:
      "Wait a moment and retry the connection check; no credential re-entry is needed.",
  },
  sv: {
    unauthenticated_oauth:
      "Öppna inställningarna för Frihet-anslutningen i Claude och logga in med OAuth; klistra aldrig in nycklar i chatten.",
    forbidden_scope_or_admission:
      "Kontrollera din arbetsytoroll och godkänn de begärda OAuth-behörigheterna på nytt i Claude.",
    workspace_unselected:
      "Välj en aktiv Frihet-arbetsyta i OAuth-anslutningen innan du kör verktyg.",
    empty_workspace_ready:
      "Kör först en skrivskyddad kontroll av företagskontext och skatteinställningar.",
    active_workspace_ready:
      "Börja med en säker skrivskyddad översikt.",
    upstream_unavailable:
      "Vänta en stund och försök igen; du behöver inte ange inloggningsuppgifter på nytt.",
  },
  de: {
    unauthenticated_oauth:
      "Öffne die Frihet-Connector-Einstellungen in Claude und melde dich per OAuth an; füge niemals Zugangsdaten im Chat ein.",
    forbidden_scope_or_admission:
      "Prüfe deine Rolle im Arbeitsbereich und autorisiere die erforderlichen OAuth-Scopes in Claude erneut.",
    workspace_unselected:
      "Wähle im OAuth-Verbindungsfluss einen aktiven Frihet-Arbeitsbereich aus, bevor du Tools ausführst.",
    empty_workspace_ready:
      "Führe zuerst eine schreibgeschützte Prüfung des Geschäftskontexts durch.",
    active_workspace_ready:
      "Starte mit einer sicheren schreibgeschützten Übersicht.",
    upstream_unavailable:
      "Warte kurz und versuche es erneut; eine erneute Anmeldung ist nicht erforderlich.",
  },
  fr: {
    unauthenticated_oauth:
      "Ouvrez les paramètres du connecteur Frihet dans Claude et connectez-vous via OAuth ; ne collez jamais d'identifiants dans le chat.",
    forbidden_scope_or_admission:
      "Vérifiez votre rôle dans l'espace de travail et réautorisez les scopes OAuth demandés dans Claude.",
    workspace_unselected:
      "Sélectionnez un espace de travail Frihet actif lors de la connexion OAuth avant d'exécuter des outils.",
    empty_workspace_ready:
      "Exécutez d'abord une lecture du contexte d'entreprise pour vérifier les paramètres fiscaux.",
    active_workspace_ready:
      "Commencez par une lecture sécurisée du contexte ou du résumé mensuel.",
    upstream_unavailable:
      "Patientez quelques instants puis réessayez ; aucune ressaisie d'identifiants n'est nécessaire.",
  },
  it: {
    unauthenticated_oauth:
      "Apri le impostazioni del connettore Frihet in Claude e accedi con OAuth; non incollare mai credenziali nella chat.",
    forbidden_scope_or_admission:
      "Verifica il tuo ruolo nell'area di lavoro e autorizza nuovamente gli scope OAuth richiesti in Claude.",
    workspace_unselected:
      "Seleziona un'area di lavoro Frihet attiva durante il flusso OAuth prima di eseguire gli strumenti.",
    empty_workspace_ready:
      "Esegui prima una verifica in sola lettura del contesto aziendale per controllare i parametri fiscali.",
    active_workspace_ready:
      "Inizia con una lettura sicura del contesto o del riepilogo mensile.",
    upstream_unavailable:
      "Attendi qualche secondo e riprova; non è necessario reinserire le credenziali.",
  },
  pt: {
    unauthenticated_oauth:
      "Abra as definições do conector Frihet no Claude e inicie sessão com OAuth; nunca cole credenciais no chat.",
    forbidden_scope_or_admission:
      "Confirme a sua função no espaço de trabalho e volte a autorizar os âmbitos OAuth necessários no Claude.",
    workspace_unselected:
      "Selecione um espaço de trabalho Frihet ativo na ligação OAuth antes de executar ferramentas.",
    empty_workspace_ready:
      "Execute primeiro uma verificação só de leitura do contexto empresarial.",
    active_workspace_ready:
      "Comece com uma leitura segura do contexto ou resumo mensal.",
    upstream_unavailable:
      "Aguarde alguns instantes e tente novamente; não precisa de voltar a autenticar.",
  },
  nl: {
    unauthenticated_oauth:
      "Open de Frihet-connectorinstellingen in Claude en meld je aan via OAuth; plak nooit inloggegevens in de chat.",
    forbidden_scope_or_admission:
      "Controleer je werkruimterol en autoriseer de vereiste OAuth-scopes opnieuw in Claude.",
    workspace_unselected:
      "Kies een actieve Frihet-werkruimte tijdens de OAuth-koppeling voordat je tools gebruikt.",
    empty_workspace_ready:
      "Voer eerst een alleen-lezen controle van de bedrijfscontext uit.",
    active_workspace_ready:
      "Begin met een veilig alleen-lezen overzicht.",
    upstream_unavailable:
      "Wacht even en probeer het opnieuw; opnieuw aanmelden is niet nodig.",
  },
  pl: {
    unauthenticated_oauth:
      "Otwórz ustawienia łącznika Frihet w Claude i zaloguj się przez OAuth; nigdy nie wklejaj poświadczeń na czacie.",
    forbidden_scope_or_admission:
      "Sprawdź swoją rolę w obszarze roboczym i ponownie autoryzuj wymagane zakresy OAuth w Claude.",
    workspace_unselected:
      "Wybierz aktywny obszar roboczy Frihet w przepływie OAuth przed uruchomieniem narzędzi.",
    empty_workspace_ready:
      "Najpierw uruchom odczyt kontekstu firmy, aby potwierdzić ustawienia podatkowe.",
    active_workspace_ready:
      "Rozpocznij od bezpiecznego podglądu w trybie tylko do odczytu.",
    upstream_unavailable:
      "Odczekaj chwilę i spróbuj ponownie; ponowne logowanie nie jest wymagane.",
  },
  da: {
    unauthenticated_oauth:
      "Åbn indstillingerne for Frihet-forbindelsen i Claude, og log ind med OAuth; indsæt aldrig adgangsoplysninger i chatten.",
    forbidden_scope_or_admission:
      "Bekræft din rolle i arbejdsområdet, og godkend de krævede OAuth-scopes igen i Claude.",
    workspace_unselected:
      "Vælg et aktivt Frihet-arbejdsområde i OAuth-forbindelsen, før du kører værktøjer.",
    empty_workspace_ready:
      "Kør først en skrivebeskyttet kontrol af virksomhedskonteksten.",
    active_workspace_ready:
      "Start med et sikkert skrivebeskyttet overblik.",
    upstream_unavailable:
      "Vent et øjeblik og prøv igen; du behøver ikke logge ind på nytt.",
  },
  no: {
    unauthenticated_oauth:
      "Åpne innstillingene for Frihet-koblingen i Claude og logg inn med OAuth; lim aldri inn legitimasjon i chatten.",
    forbidden_scope_or_admission:
      "Bekreft rollen din i arbeidsområdet og godkjenn de nødvendige OAuth-scopene på nytt i Claude.",
    workspace_unselected:
      "Velg et aktivt Frihet-arbeidsområde i OAuth-flyten før du kjører verktøy.",
    empty_workspace_ready:
      "Kjør først en skrivebeskyttet sjekk av bedriftskonteksten.",
    active_workspace_ready:
      "Start med en trygg skrivebeskyttet oversikt.",
    upstream_unavailable:
      "Vent et øyeblikk og prøv igjen; du trenger ikke å logge inn på nytt.",
  },
  fi: {
    unauthenticated_oauth:
      "Avaa Frihet-yhdistimen asetukset Claudessa ja kirjaudu sisään OAuthilla; älä koskaan liitä tunnuksia chattiin.",
    forbidden_scope_or_admission:
      "Varmista työtilan roolisi ja valtuuta vaaditut OAuth-laajuudet uudelleen Claudessa.",
    workspace_unselected:
      "Valitse aktiivinen Frihet-työtila OAuth-yhteyden aikana ennen työkalujen käyttöä.",
    empty_workspace_ready:
      "Suorita ensin vain luku -muotoinen yrityskontekstin tarkistus.",
    active_workspace_ready:
      "Aloita turvallisella vain luku -yhteenvedolla.",
    upstream_unavailable:
      "Odota hetki ja yritä uudelleen; uutta kirjautumista ei tarvita.",
  },
  cs: {
    unauthenticated_oauth:
      "Otevřete nastavení konektoru Frihet v Claude a přihlaste se přes OAuth; nikdy nevkládejte přístupové údaje do chatu.",
    forbidden_scope_or_admission:
      "Ověřte svou roli v pracovním prostoru a znovu potvrďte požadované rozsahy OAuth v Claude.",
    workspace_unselected:
      "Před spuštěním nástrojů vyberte v autorizaci OAuth aktivní pracovní prostor Frihet.",
    empty_workspace_ready:
      "Nejprve spusťte kontrolu kontextu firmy v režimu jen pro čtení.",
    active_workspace_ready:
      "Začněte bezpečným přehledem jen pro čtení.",
    upstream_unavailable:
      "Chvíli počkejte a zkuste to znovu; není třeba znovu zadávat přihlášení.",
  },
  ro: {
    unauthenticated_oauth:
      "Deschide setările conectorului Frihet în Claude și conectează-te prin OAuth; nu lipi niciodată credențiale în chat.",
    forbidden_scope_or_admission:
      "Verifică rolul tău în spațiul de lucru și reautorizează scopurile OAuth necesare în Claude.",
    workspace_unselected:
      "Selectează un spațiu de lucru Frihet activ în fluxul OAuth înainte de a rula instrumente.",
    empty_workspace_ready:
      "Rulează mai întâi o verificare doar-citire a contextului firmei.",
    active_workspace_ready:
      "Începe cu o consultare sigură doar-citire.",
    upstream_unavailable:
      "Așteaptă câteva secunde și reîncearcă; nu este nevoie să te reconectezi.",
  },
  hu: {
    unauthenticated_oauth:
      "Nyisd meg a Frihet-összekötő beállításait a Claude-ban, és jelentkezz be OAuth-tal; soha ne illessz be hitelesítő adatokat a csevegésbe.",
    forbidden_scope_or_admission:
      "Ellenőrizd a munkaterületi szerepkörödet, és engedélyezd újra a kért OAuth-hatóköröket a Claude-ban.",
    workspace_unselected:
      "Válassz egy aktív Frihet-munkaterületet az OAuth-folyamatban az eszközök futtatása előtt.",
    empty_workspace_ready:
      "Futtass először egy csak olvasási üzleti környezet-ellenőrzést.",
    active_workspace_ready:
      "Kezdj egy biztonságos, csak olvasási áttekintéssel.",
    upstream_unavailable:
      "Várj egy pillanatot, és próbáld újra; nincs szükség újbóli bejelentkezésre.",
  },
  el: {
    unauthenticated_oauth:
      "Άνοιξε τις ρυθμίσεις του συνδέσμου Frihet στο Claude και συνδέσου με OAuth· μην επικολλάς ποτέ διαπιστευτήρια στη συνομιλία.",
    forbidden_scope_or_admission:
      "Έλεγξε τον ρόλο σου στον χώρο εργασίας και εξουσιοδότησε ξανά τα απαιτούμενα OAuth scopes στο Claude.",
    workspace_unselected:
      "Επίλεξε έναν ενεργό χώρο εργασίας Frihet κατά τη σύνδεση OAuth πριν εκτελέσεις εργαλεία.",
    empty_workspace_ready:
      "Εκτέλεσε πρώτα έναν έλεγχο μόνο ανάγνωσης του επιχειρηματικού πλαισίου.",
    active_workspace_ready:
      "Ξεκίνησε με μια ασφαλή επισκόπηση μόνο ανάγνωσης.",
    upstream_unavailable:
      "Περίμενε λίγο και προσπάθησε ξανά· δεν απαιτείται νέα είσοδος.",
  },
  ca: {
    unauthenticated_oauth:
      "Obre la configuració del connector de Frihet a Claude i inicia sessió amb OAuth; no enganxis mai credencials al xat.",
    forbidden_scope_or_admission:
      "Comprova el teu rol a l'espai de treball i torna a autoritzar els abasts OAuth sol·licitats a Claude.",
    workspace_unselected:
      "Selecciona un espai de treball actiu de Frihet durant la connexió OAuth abans d'executar eines.",
    empty_workspace_ready:
      "Executa primer una comprovació de només lectura del context empresarial.",
    active_workspace_ready:
      "Comença amb una lectura segura de context o resum mensual.",
    upstream_unavailable:
      "Espera uns segons i torna-ho a intentar; no cal tornar a introduir credencials.",
  },
};

export function normalizeClaudeWorkflowLocale(locale?: string): ClaudeWorkflowLocale {
  if (typeof locale !== "string") return "en";
  const trimmed = locale.trim().toLowerCase();
  if (!trimmed) return "en";
  const base = trimmed.split(/[-_]/u)[0] ?? "";
  return SUPPORTED_LOCALE_SET.has(base) ? (base as ClaudeWorkflowLocale) : "en";
}

function trimmedId(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

// Precedence: facts the client already holds (callback error, session, selected and
// intended workspace) come first because they do not depend on a response; then a real
// HTTP status; only then a missing response (transport failure). An outage must never be
// reported to someone who is not signed in or is on the wrong workspace.
function classifyFirstConnectionState(
  probe: ClaudeFirstConnectionProbe,
): FirstConnectionState {
  // The callback rejected an unverified email before any token existed, so this probe has
  // `oauthAuthenticated: false`; sending that user to "sign in again" would loop.
  if (
    typeof probe.oauthCallbackError === "string" &&
    probe.oauthCallbackError.trim() === OAUTH_CALLBACK_VERIFIED_EMAIL_REQUIRED
  ) {
    return "unverified_account";
  }

  // Missing connection vs expired session: the backend gives no discriminator
  // (the 401 challenge is `error="invalid_token"`, "Missing or invalid access
  // token", for both), so they stay one state with one recovery.
  const rawStatus = probe.httpStatus;
  const status =
    typeof rawStatus === "number" && Number.isFinite(rawStatus) && rawStatus !== 0
      ? rawStatus
      : undefined;
  if (!probe.oauthAuthenticated || status === 401) {
    return "unauthenticated_oauth";
  }

  const workspaceId = trimmedId(probe.selectedWorkspaceId);
  if (!workspaceId) {
    return "workspace_unselected";
  }

  const intended = probe.intendedWorkspaceId;
  if (intended !== undefined && intended !== null) {
    // A non-string intent cannot be compared: treat it as a mismatch, not as no intent.
    if (typeof intended !== "string") return "workspace_mismatch";
    const intendedId = intended.trim();
    if (intendedId && intendedId !== workspaceId) return "workspace_mismatch";
  }

  if (status !== undefined && (status >= 500 || status === 408 || status === 429)) {
    return "upstream_unavailable";
  }

  // Unverified email vs denied feature: tool 403s carry no stable code (they are logged as a
  // code-less "forbidden"); the unverified signal is the OAuth callback error above, which
  // never reaches this branch with a session. A session + 403 is one state.
  if (status === 403) {
    return "forbidden_scope_or_admission";
  }

  // No HTTP response at all: network error / timeout (`httpStatus: 0` is the same).
  if (
    (probe.transportFailure !== undefined && probe.transportFailure !== null) ||
    rawStatus === 0
  ) {
    return "upstream_unavailable";
  }

  const count = probe.invoiceCount;
  // Any other non-2xx status is not a successful read, so the count is not trustworthy.
  if (
    (status !== undefined && (status < 200 || status >= 300)) ||
    typeof count !== "number" ||
    !Number.isInteger(count) ||
    count < 0
  ) {
    return "workspace_ready_count_unknown";
  }
  return count === 0 ? "empty_workspace_ready" : "active_workspace_ready";
}

export function diagnoseClaudeFirstConnection(
  probe: ClaudeFirstConnectionProbe,
): ClaudeFirstConnectionDiagnosis {
  const locale = normalizeClaudeWorkflowLocale(probe.locale);
  const state = classifyFirstConnectionState(probe);
  const readyForFirstCall =
    state === "empty_workspace_ready" ||
    state === "active_workspace_ready" ||
    state === "workspace_ready_count_unknown";

  const exposedSet = new Set(
    Array.isArray(probe.exposedTools)
      ? probe.exposedTools
          .filter((tool): tool is string => typeof tool === "string")
          .map((tool) => tool.trim())
          .filter(Boolean)
      : [],
  );

  const availableCandidateTools: RecommendedFirstUtilityTool[] = readyForFirstCall
    ? FIRST_UTILITY_READ_ONLY_TOOL_PRIORITY.filter((tool) => exposedSet.has(tool))
    : [];

  const recommendedFirstTool: RecommendedFirstUtilityTool | null =
    availableCandidateTools[0] ?? null;

  const workspaceStatus: ClaudeFirstConnectionDiagnosis["workspaceStatus"] =
    state === "workspace_unselected"
      ? "unselected"
      : state === "workspace_mismatch"
        ? "mismatch"
        : state === "empty_workspace_ready"
          ? "empty"
          : state === "active_workspace_ready"
            ? "active"
            : "unknown";

  return {
    state,
    locale,
    readyForFirstCall,
    asksForApiKeyInChat: false,
    authMethod: "oauth",
    recommendedFirstTool,
    availableCandidateTools,
    workspaceStatus,
    summary: copyFor(CLAUDE_WORKFLOW_COPY, EXTENDED_STATE_SUMMARY, locale, state),
    recoveryStep: copyFor(CLAUDE_RECOVERY_STEPS, EXTENDED_STATE_RECOVERY, locale, state),
  };
}

// ---------------------------------------------------------------------------
// #353 Actionable Redacted Product Feedback Draft Builder
// ---------------------------------------------------------------------------

export type FeedbackAffectedSurface =
  | "claude_connector"
  | "claude_plugin"
  | "chatgpt_plugin"
  | "mcp_remote"
  | "mcp_local";

export type FeedbackErrorCategory =
  | "auth_oauth"
  | "missing_tool"
  | "validation_conflict"
  | "fiscal_mismatch"
  | "timeout_upstream"
  | "ui_rendering"
  | "other";

export interface RedactedProductFeedbackInput {
  readonly intendedAction: string;
  readonly affectedSurface: FeedbackAffectedSurface;
  readonly errorCategory: FeedbackErrorCategory;
  readonly expectedBehavior: string;
  readonly actualBehavior: string;
  readonly reproducibleSteps?: readonly string[];
  readonly correlationRef?: string;
  readonly rawContextPayload?: Record<string, unknown>;
}

export interface RedactedProductFeedbackStructuredDraft {
  readonly intendedAction: string;
  readonly affectedSurface: FeedbackAffectedSurface;
  readonly errorCategory: FeedbackErrorCategory;
  readonly expectedBehavior: string;
  readonly actualBehavior: string;
  readonly reproducibleSteps: readonly string[];
  readonly correlationRef?: string;
  readonly contextSummary?: Record<string, unknown>;
}

export interface RedactedProductFeedbackDraftResult {
  readonly draftOnly: true;
  readonly autoSubmitted: false;
  readonly requiresUserReviewBeforeShare: true;
  readonly redactedByDefault: true;
  readonly scrubbedFieldsCount: number;
  readonly markdownPreview: string;
  readonly structuredDraft: RedactedProductFeedbackStructuredDraft;
}

const EXTRA_CONTEXT_SENSITIVE_KEYS: ReadonlySet<string> = new Set([
  "token",
  "clientsecret",
  "signingsecret",
  "credentials",
  "cookie",
  "setcookie",
  "nss",
  "email",
  "phone",
  "phonenumber",
  "mobile",
  "searchtokens",
  "clientname",
  "customername",
  "vendorname",
  "suppliername",
  "cardnumber",
  "pan",
]);

const MONETARY_CONTEXT_SUFFIXES = [
  "amount",
  "total",
  "subtotal",
  "balance",
  "price",
] as const;

function normalizeContextKey(key: string): string {
  return key.replace(/[^a-z0-9]/giu, "").toLowerCase();
}

function isSensitiveContextKey(normalized: string): boolean {
  if (EXTRA_CONTEXT_SENSITIVE_KEYS.has(normalized)) {
    return true;
  }
  return MONETARY_CONTEXT_SUFFIXES.some(
    (suffix) => normalized === suffix || normalized.endsWith(suffix),
  );
}

const CURRENCY_CODES_RE =
  "EUR|USD|GBP|SEK|DKK|NOK|PLN|CZK|RON|HUF|CHF";
const AMOUNT_NUMBER_RE =
  "-?\\d+(?:[., ]\\d{3})*(?:[.,]\\d{1,2})?";

const TEXT_SCRUB_PATTERNS: readonly RegExp[] = [
  // 1. Authorization headers, Bearer/Basic tokens, JWTs, API/OAuth/webhook keys.
  /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/-]{8,}={0,2}(?![A-Za-z0-9._~+/=-])/giu,
  /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/gu,
  /\b(?:fri|sk|pk|whsec|oauth|tok|sess)_[A-Za-z0-9_-]{8,}\b/giu,
  /\bsk-[A-Za-z0-9_-]{8,}\b/giu,
  /\bya29\.[A-Za-z0-9._-]{8,}\b/gu,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/giu,
  /\b(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|id[_ -]?token|client[_ -]?secret|signing[_ -]?secret|password|authorization)\s*(?::|=|\bis\b|\bwas\b)\s*["']?[^\s"',;)}]+["']?/giu,

  // 2. IBANs (allow single spaces/hyphens inside the account body without eating prose).
  /(?<![A-Za-z0-9])[A-Z]{2}\d{2}(?:[ -]?[A-Z0-9]){10,30}(?![A-Za-z0-9])/gu,

  // 3. Card-like digit sequences (13-19 digits, plain or 4-digit grouped).
  /(?<!\d)(?:\d{4}[ -]){3}\d{1,7}(?!\d)/gu,
  /\b\d{13,19}\b/gu,

  // 4. EU VAT IDs & Spanish NIF / NIE / CIF.
  /\b(?:AT|BE|BG|CY|CZ|DE|DK|EE|EL|ES|FI|FR|GR|HR|HU|IE|IT|LT|LU|LV|MT|NL|PL|PT|RO|SE|SI|SK|XI|GB)[-\s]?(?:U?\d{7,12}|[A-Z0-9]{2}\d{7,10}|[A-HJNP-SUVW]\d{7}[0-9A-J]|[XYZ]\d{7}[A-Z]|\d{7,8}[A-Z]|\d{9}B\d{2}|\d{7}[A-Z]{1,2})\b/gu,
  /\b[XYZ][-\s]?\d{7}[-\s]?[A-Z]\b/gu,
  /\b[A-HJNP-SUVW][-\s]?\d{7}[-\s]?[0-9A-J]\b/gu,
  /\b\d{7,8}[-\s]?[A-Z]\b/gu,

  // 5. Email addresses.
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gu,

  // 6. Phone numbers (international prefix or grouped 9-10 digit formats; preserves ISO dates and versions).
  /(?<![\w.])(?:\+|00)\d{1,3}[\s.-]?(?:\(?\d{1,4}\)?[\s.-]?){2,5}\d{2,4}\b/gu,
  /(?<!\d)(?:\(\d{2,4}\)\s*|\d{3}[\s.-])\d{3}[\s.-]\d{3,4}(?!\d)/gu,
  /\b[6789]\d{2}[\s.-]\d{2,3}[\s.-]\d{2,3}(?:[\s.-]\d{2})?\b/gu,

  // 7. Monetary amounts embedded in error snippets (e.g. 1.234,56 €, $250.00, EUR 900).
  new RegExp(
    `(?:[€$£¥]\\s*${AMOUNT_NUMBER_RE}|\\b(?:${CURRENCY_CODES_RE})\\s+${AMOUNT_NUMBER_RE}\\b|${AMOUNT_NUMBER_RE}\\s*(?:[€$£¥]|\\b(?:${CURRENCY_CODES_RE}|kr)\\b))`,
    "gu",
  ),
];

export function scrubFeedbackText(value: string): string {
  let result = value;
  for (const pattern of TEXT_SCRUB_PATTERNS) {
    result = result.replace(pattern, REDACTED);
  }
  return result;
}

function scrubContextTree(
  value: unknown,
  depth = 0,
): { readonly value: unknown; readonly scrubbedCount: number } {
  if (depth > 16) return { value: REDACTED, scrubbedCount: 1 };
  if (typeof value === "string") {
    const scrubbed = scrubFeedbackText(value);
    return {
      value: scrubbed,
      scrubbedCount: scrubbed !== value ? 1 : 0,
    };
  }
  if (value === null || typeof value !== "object") {
    return { value, scrubbedCount: 0 };
  }
  if (Array.isArray(value)) {
    let scrubbedCount = 0;
    const out = value.map((item) => {
      const next = scrubContextTree(item, depth + 1);
      scrubbedCount += next.scrubbedCount;
      return next.value;
    });
    return { value: out, scrubbedCount };
  }

  let scrubbedCount = 0;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (isSensitiveContextKey(normalizeContextKey(key))) {
      if (item !== null && typeof item !== "boolean") {
        scrubbedCount += 1;
        continue;
      }
    }
    const next = scrubContextTree(item, depth + 1);
    scrubbedCount += next.scrubbedCount;
    out[key] = next.value;
  }
  return { value: out, scrubbedCount };
}

function countRemovedOrMaskedKeys(
  rawObj: unknown,
  redactedObj: unknown,
  depth = 0,
): number {
  if (depth > 16) return 0;
  if (
    rawObj === null ||
    typeof rawObj !== "object" ||
    redactedObj === null ||
    typeof redactedObj !== "object"
  ) {
    return rawObj !== redactedObj ? 1 : 0;
  }
  if (Array.isArray(rawObj) && Array.isArray(redactedObj)) {
    let diff = 0;
    const len = Math.max(rawObj.length, redactedObj.length);
    for (let i = 0; i < len; i += 1) {
      diff += countRemovedOrMaskedKeys(rawObj[i], redactedObj[i], depth + 1);
    }
    return diff;
  }
  const rawRec = rawObj as Record<string, unknown>;
  const redRec = redactedObj as Record<string, unknown>;
  let count = 0;
  for (const key of Object.keys(rawRec)) {
    if (!(key in redRec)) {
      count += 1;
    } else {
      count += countRemovedOrMaskedKeys(rawRec[key], redRec[key], depth + 1);
    }
  }
  return count;
}

export function prepareRedactedProductFeedbackDraft(
  input: RedactedProductFeedbackInput,
): RedactedProductFeedbackDraftResult {
  let scrubbedFieldsCount = 0;

  const scrubField = (raw: string): string => {
    const scrubbed = scrubFeedbackText(raw);
    if (scrubbed !== raw) scrubbedFieldsCount += 1;
    return scrubbed;
  };

  const intendedAction = scrubField(input.intendedAction);
  const expectedBehavior = scrubField(input.expectedBehavior);
  const actualBehavior = scrubField(input.actualBehavior);
  const reproducibleSteps = Array.isArray(input.reproducibleSteps)
    ? input.reproducibleSteps
        .filter((step): step is string => typeof step === "string")
        .map((step) => scrubField(step))
    : [];

  const correlationRef =
    typeof input.correlationRef === "string" && input.correlationRef.trim()
      ? scrubField(input.correlationRef.trim())
      : undefined;

  let contextSummary: Record<string, unknown> | undefined;
  if (input.rawContextPayload && typeof input.rawContextPayload === "object") {
    const policyRedacted = redactPolicyOutput(input.rawContextPayload);
    const policyChanges = countRemovedOrMaskedKeys(
      input.rawContextPayload,
      policyRedacted,
    );
    const treeScrubbed = scrubContextTree(policyRedacted);
    scrubbedFieldsCount += policyChanges + treeScrubbed.scrubbedCount;
    contextSummary =
      treeScrubbed.value !== null && typeof treeScrubbed.value === "object"
        ? (treeScrubbed.value as Record<string, unknown>)
        : undefined;
  }

  const structuredDraft: RedactedProductFeedbackStructuredDraft = {
    intendedAction,
    affectedSurface: input.affectedSurface,
    errorCategory: input.errorCategory,
    expectedBehavior,
    actualBehavior,
    reproducibleSteps,
    ...(correlationRef !== undefined ? { correlationRef } : {}),
    ...(contextSummary !== undefined ? { contextSummary } : {}),
  };

  const lines: string[] = [
    "## Product Feedback Draft (Redacted — Review Before Sharing)",
    "",
    `- **Surface:** \`${structuredDraft.affectedSurface}\``,
    `- **Category:** \`${structuredDraft.errorCategory}\``,
    `- **Intended action:** ${structuredDraft.intendedAction}`,
    `- **Expected behavior:** ${structuredDraft.expectedBehavior}`,
    `- **Actual behavior:** ${structuredDraft.actualBehavior}`,
  ];

  if (structuredDraft.correlationRef) {
    lines.push(`- **Correlation ref:** \`${structuredDraft.correlationRef}\``);
  }

  if (structuredDraft.reproducibleSteps.length > 0) {
    lines.push("", "### Steps to Reproduce");
    structuredDraft.reproducibleSteps.forEach((step, idx) => {
      lines.push(`${idx + 1}. ${step}`);
    });
  }

  if (structuredDraft.contextSummary) {
    lines.push(
      "",
      "### Redacted Context Summary",
      "```json",
      JSON.stringify(structuredDraft.contextSummary, null, 2),
      "```",
    );
  }

  lines.push(
    "",
    "> Draft only: not submitted automatically. Please review before sharing.",
  );

  const markdownPreview = scrubFeedbackText(lines.join("\n"));

  return {
    draftOnly: true,
    autoSubmitted: false,
    requiresUserReviewBeforeShare: true,
    redactedByDefault: true,
    scrubbedFieldsCount,
    markdownPreview,
    structuredDraft,
  };
}
