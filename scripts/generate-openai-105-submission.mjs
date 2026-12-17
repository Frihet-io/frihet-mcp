#!/usr/bin/env node

import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  localMcpSurfaceComposition,
  registerMcpSurface,
} from "../dist/server-composition.js";

const DIR = new URL("../marketplace/openai-1.0.5/", import.meta.url);
const SUBMISSION_PATH = fileURLToPath(new URL("chatgpt-app-submission.json", DIR));
const PLUGIN_PATH = fileURLToPath(new URL("plugin.json", DIR));
const MCP_PATH = fileURLToPath(new URL("mcp.json", DIR));
const SCHEMA_PATH = fileURLToPath(
  new URL("../marketplace/openai/chatgpt-app-submission.v1.schema.json", import.meta.url),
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

const TOOL_FACTS = {
  clone_invoice_to_draft: webhookWrite(
    "clones an existing invoice into a new numbered draft preserving stored line items, canonical clientId, and recorded tax rates while returning authoritative fiscalBreakdown and appUrl",
    "advance the workspace numbering counter, consume monthly invoice usage, deliver invoice-created webhook events to active owner-configured endpoints, and notify eligible admins or accountants",
    "the numbering-counter advance, external webhook delivery, and workspace notifications cannot be recalled",
  ),
  convert_quote_to_draft_invoice: webhookWrite(
    "creates a numbered draft invoice from an existing quote preserving stored line items, canonical clientId, and recorded tax rates while returning authoritative fiscalBreakdown and appUrl",
    "advance the workspace numbering counter, consume monthly invoice usage, deliver invoice-created webhook events to active owner-configured endpoints, and notify eligible admins or accountants",
    "the numbering-counter advance, external webhook delivery, and workspace notifications cannot be recalled",
  ),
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
    "creates an expense record supporting canonical vendorId, idempotencyKey retry safety, and pre-write three-day duplicate checking on an explicit date that determines its accounting and future tax-report period, may first create and link a vendor in a separate step that can remain if the later expense write fails, and records an explicit tax-deductible choice without filing anything",
    "deliver the resulting expense-created event to active owner-configured endpoints, notify eligible workspace admins or accountants in-app and through Novu, and possibly award referral activation credits to another Frihet account",
    "external event delivery, workspace notification, and any referral-credit award cannot be recalled",
  ),
  create_invoice: webhookWrite(
    "creates a numbered invoice draft supporting optional clientId, createClientIfMissing, irpfRate, seriesId, and idempotencyKey parameters, advances the workspace numbering counter, consumes monthly invoice usage, and returns a canonical fiscalBreakdown",
    "send invoice-creation analytics to PostHog's analytics service only with the connected account's separate analytics consent in Frihet, deliver one or more resulting invoice-created or client-created events to active owner-configured endpoints, notify eligible workspace admins or accountants in-app and through Novu, and award referral activation credits to another Frihet account",
    "the numbering-counter advance, analytics and external event delivery, workspace notification, and any referral-credit award cannot be recalled",
  ),
  create_product: webhookWrite(
    "creates a product or service catalogue record",
    "deliver the resulting product-created event to active endpoints previously configured by the workspace owner",
    "an external webhook delivery cannot be recalled",
  ),
  create_quote: webhookWrite(
    "creates a numbered quote draft supporting optional clientId and irpfRate parameters, advances the workspace numbering counter, and may create and link a client when no exact match exists",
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
    behavior:
      "permanently removes only a clean draft with no delivery, response, attachment, or conversion evidence, refuses a protected draft, or cancels a non-draft quote",
    event: "a quote-updated event when a non-draft quote is cancelled",
  },
  execute_monthly_billing_batch: webhookWrite(
    "creates numbered invoice drafts for explicitly selected target-month billing clients after checking fiscal period locks, target-month duplicates, per-item confirmation, and per-item idempotency keys while recovering partial failures cleanly",
    "advance the workspace numbering counter, consume monthly invoice usage, create draft invoices, deliver resulting invoice-created events to active owner-configured endpoints, and notify eligible workspace admins or accountants",
    "the numbering-counter advance, monthly usage consumption, created draft records, and any external webhook or notification delivery cannot be recalled",
  ),
  get_business_context: read("workspace defaults, plan usage, recent activity, and current-month totals"),
  get_business_period_summary: read(
    "issue-date cohort period summaries and month-over-month currency-safe comparisons covering issued billing, drafts, and tri-state expenses",
  ),
  get_client: read(
    "one client record through a reviewed DTO with no dedicated government-identifier or precise-address fields",
  ),
  get_daily_operational_brief: read(
    "the prioritized daily workspace brief with strict draft/issued/paid separation and source record provenance",
  ),
  get_expense: read("one expense record"),
  get_invoice: read(
    "one invoice with its stored line items, dates, lifecycle status, and authoritative v7 fiscalBreakdown including withholdingStatus and netTotal",
  ),
  get_invoice_payment_link: read(
    "only the already-stored client portal payment URL and payment status metadata for one invoice without creating Stripe Checkout sessions or moving funds",
  ),
  get_product: read("one product or service catalogue record"),
  get_quote: read(
    "one quote with its stored line items, linked-client context, dates, and status, while a calculated total may be absent",
  ),
  get_vendor: read(
    "one vendor record through a reviewed DTO with no dedicated government-identifier or precise-address fields",
  ),
  list_client_activities: read("the activity timeline for one client"),
  list_client_contacts: read("the contacts attached to one client"),
  list_client_notes: read("the notes attached to one client"),
  list_clients: read(
    "the paginated client list through a reviewed DTO with no dedicated government-identifier or precise-address fields",
  ),
  list_expenses: read("the paginated expense list and selected business filters"),
  list_invoices: read(
    "the paginated invoice list with v7 fiscalBreakdown totals, withholding status, and selected status or date filters",
  ),
  list_products: read("the product and service catalogue"),
  list_quotes: read("the paginated quote list and selected status or date filters"),
  list_series: read("workspace invoice and quote numbering series metadata including prefixes and active flags"),
  list_vendors: read(
    "the paginated vendor list through a reviewed DTO with no dedicated government-identifier or precise-address fields",
  ),
  log_client_activity: webhookWrite(
    "adds a call, email, meeting, or task entry to one client timeline and, for call, meeting, or email entries, updates the parent client's latest-activity fields",
    "deliver the resulting full client-updated event to active owner-configured endpoints for call, meeting, or email entries, while task entries do not update the parent client",
    "an external webhook delivery cannot be recalled",
  ),
  period_close_status: read("accounting period lock status for a target fiscal month or year without modifying period state"),
  prepare_expense_document_inbox: read(
    "one to twenty extracted receipt payloads to match canonical vendors, check existing and intra-batch expense duplicates, verify accounting period locks, and build a staged pre-write review queue",
  ),
  prepare_monthly_billing_plan: read(
    "a read-only habitual-client monthly billing plan combining recent invoices, recurring templates, unbilled billable hours, billable expenses, accepted quotes, numbering series, and fiscal period lock status",
  ),
  prepare_receivables_collection_review: read(
    "unpaid and overdue invoices with currency-separated nominal balances, stored client portal payment links when present, partial-payment status, and non-binding follow-up preparation without initiating money transfers",
  ),
  review_expenses: read(
    "an interactive visual expense review surface highlighting missing supplier or category metadata, deductibility, receipt provenance, and possible duplicates",
  ),
  review_invoices: read(
    "an interactive visual invoice review surface with separated currency buckets, due dates, nominal unpaid balance semantics, and authoritative breakdowns",
  ),
  review_monthly_billing: read(
    "an interactive visual Monthly Billing Preparation Center unifying habitual clients, recurring templates, billable hours, billable expenses, and accepted quotes for explicit draft selection",
  ),
  review_today: read(
    "an interactive visual daily operational summary separating drafts, issued documents, nominal unpaid totals, priorities, and declared unknowns",
  ),
  search_clients: read(
    "commercial-name client matches across paginated workspace pages with explicit ambiguity, scan coverage, and recent CRM context",
  ),
  search_invoices: read(
    "invoice records matching a text query with v7 fiscalBreakdown totals, withholding status, and selected filters",
  ),
  search_vendors: read(
    "commercial-name vendor matches across paginated workspace pages with explicit ambiguity, scan coverage, and recent expenses",
  ),
  search_workspace_context: read(
    "cross-workspace commercial records matched by safe workspace search while rejecting tax-ID, IBAN, or payment-card queries",
  ),
  update_client: webhookWrite(
    "updates only the supplied fields on one client",
    "deliver the resulting client-updated event to active endpoints previously configured by the workspace owner",
    "an external webhook delivery cannot be recalled",
  ),
  update_draft_invoice: webhookWrite(
    "updates line items, client link, dates, tax rates, or notes on an existing draft invoice atomically under backend draft preconditions while refusing 409 on issued or hashed invoices",
    "deliver the resulting invoice-updated event to active endpoints previously configured by the workspace owner",
    "modifying draft fields and any external webhook delivery cannot be recalled",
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

const TRANSLATIONS_16 = {
  "es-ES": {
    subtitle: "Facturas, gastos, CRM y ERP",
    description:
      "Facturas, presupuestos, gastos, productos y clientes en un solo sitio. Gestión sin drama.\n\nLleva la operativa diaria desde ChatGPT con tu espacio conectado de Frihet — diseñado para negocios y organizaciones de cualquier tamaño, en cualquier país y en cualquier idioma. Incluye cuatro flujos guiados: prioridades operativas del día y comparativas mensuales por moneda, borradores numerados de facturas y presupuestos con cálculo exacto de impuestos y retenciones, control de gastos con fecha y deducibilidad, y búsqueda comercial de clientes y proveedores.\n\nConéctate de forma segura mediante OAuth (sin clave de API). Cada escritura crea o actualiza registros internos o borradores solo tras tu confirmación explícita, admite idempotencyKey al crear facturas e informa de sus efectos: reserva de numeración y avance del contador (los borradores de factura consumen uso mensual), posible creación o vinculación de clientes o proveedores, entrega de eventos a webhooks configurados por el propietario, avisos a administradores o asesores y analítica mínima en la UE únicamente si la cuenta conectada la activó por separado en Frihet.\n\nAlcance y límites: opera solo sobre registros internos y estados o fechas de pago guardados. No mueve dinero ni ejecuta transferencias bancarias o con tarjeta, no envía facturas definitivas por correo, no presenta impuestos y no accede a banca ni nóminas.",
  },
  "pt-BR": {
    subtitle: "Faturas, despesas, CRM e ERP",
    description:
      "Faturas, orçamentos, despesas, produtos e clientes em um só lugar. Gestão sem drama.\n\nConduza a rotina diária pelo ChatGPT com seu espaço Frihet conectado — feito para negócios e organizações de qualquer porte, em qualquer país e idioma. Inclui quatro fluxos guiados: prioridades operacionais do dia e comparativos mensais por moeda, rascunhos numerados de faturas e orçamentos com cálculo exato de impostos e retenções, controle de despesas por data e dedutibilidade, e busca comercial de clientes e fornecedores.\n\nEntre com segurança via OAuth (sem chave de API). Toda escrita cria ou atualiza registros internos ou rascunhos apenas após confirmação explícita, aceita criação idempotente de faturas e informa efeitos duradouros: reserva de numeração e avanço do contador (rascunhos de fatura consomem uso mensal), criação ou vínculo de clientes ou fornecedores, envio de eventos a webhooks configurados pelo proprietário, notificações a administradores ou contadores, créditos de indicação e analítica mínima hospedada na UE somente se ativada à parte no Frihet.\n\nEscopo e limites: atua apenas sobre registros internos e status ou datas de pagamento salvos. Não movimenta dinheiro nem faz transferências bancárias ou de cartão, não envia e-mails finais de fatura, não entrega declarações fiscais nem acessa dados bancários ou de folha.",
  },
  "fr-FR": {
    subtitle: "Factures, dépenses, CRM & ERP",
    description:
      "Devis, factures, dépenses, catalogue et clients au même endroit. La gestion sans drame.\n\nPilotez vos opérations quotidiennes depuis ChatGPT avec votre espace Frihet connecté — conçu pour les entreprises et organisations de toute taille, dans tout pays et toute langue. Frihet réunit quatre workflows guidés : priorités opérationnelles du jour et comparaisons mensuelles par devise, brouillons numérotés de factures et devis avec calcul exact des taxes et retenues, suivi des dépenses datées avec déductibilité explicite, et recherche commerciale clients et fournisseurs.\n\nConnectez-vous via OAuth (sans clé API). Chaque écriture ne crée ou ne met à jour des enregistrements internes ou brouillons qu'après confirmation explicite, prend en charge l'idempotence et précise ses effets : réservation de numéro et incrément du compteur (les brouillons de facture comptent dans l'usage mensuel), création ou liaison possible de clients ou fournisseurs, webhooks configurés par le propriétaire, alertes internes et télémétrie minimale hébergée dans l'UE uniquement si elle a été activée séparément dans Frihet.\n\nPérimètre et limites : agit uniquement sur les données internes et statuts de paiement enregistrés. N'exécute aucun virement ou paiement par carte, n'envoie pas de factures définitives par e-mail, ne dépose aucune déclaration fiscale et n'accède ni aux comptes bancaires ni à la paie.",
  },
  "de-DE": {
    subtitle: "Rechnungen, Ausgaben & ERP",
    description:
      "Rechnungen, Angebote, Ausgaben, Produkte und Kunden an einem Ort. Unternehmensführung ohne Drama.\n\nSteuern Sie Ihren Betriebsalltag direkt in ChatGPT über Ihren verbundenen Frihet-Workspace — für Unternehmen und Organisationen jeder Größe, in jedem Land und jeder Sprache. Enthält vier geführte Abläufe: tägliche Prioritäten und währungssichere Monatsvergleiche, nummerierte Rechnungs- und Angebotsentwürfe mit exakten Steuer- und Einbehaltsbeträgen, datierte Ausgaben mit klarer Abzugsfähigkeit sowie kommerzielle Kunden- und Lieferantensuche.\n\nSichere Anmeldung über OAuth (kein API-Schlüssel nötig). Jeder Schreibvorgang erstellt oder ändert interne Datensätze oder Entwürfe erst nach ausdrücklicher Bestätigung, unterstützt Idempotenz bei Rechnungen und weist dauerhafte Wirkungen aus: Reservierung von Nummernkreisen und Zählerstand, mögliches Anlegen oder Verknüpfen von Kunden oder Lieferanten, Webhooks des Workspace-Inhabers, interne Benachrichtigungen sowie minimierte Analyse-Events in der EU nur bei separater Zustimmung in Frihet.\n\nGrenzen: arbeitet ausschließlich mit internen Datensätzen und gespeicherten Zahlungsdaten. Führt keine Bank- oder Kartenzahlungen aus, versendet keine endgültigen Rechnungs-E-Mails, übermittelt keine Steuererklärungen und greift nicht auf Bankkonten oder Lohnabrechnung zu.",
  },
  "it-IT": {
    subtitle: "Fatture, spese, CRM ed ERP",
    description:
      "Fatture, preventivi, spese, catalogo e clienti in un unico posto. Gestione senza drammi.\n\nGestisci l'operatività quotidiana da ChatGPT con il tuo workspace Frihet connesso — progettato per aziende e organizzazioni di qualsiasi dimensione, in ogni Paese e lingua. Include quattro flussi guidati: priorità operative giornaliere e confronti mensili separati per valuta, bozze numerate di fatture e preventivi con calcolo accurato di imposte e ritenute, registrazione spese per data e deducibilità, e ricerca commerciale di clienti e fornitori.\n\nAccesso sicuro tramite OAuth (nessuna chiave API richiesta). Ogni scrittura crea o aggiorna record interni o bozze solo dopo conferma esplicita, supporta l'idempotenza sulle fatture e segnala gli effetti: riserva della numerazione e avanzamento contatore (le bozze incidono sulla quota mensile), eventuale creazione o collegamento di clienti o fornitori, webhook configurati dal titolare, notifiche interne e telemetria minima nell'UE solo se attivata separatamente in Frihet.\n\nAmbito e limiti: opera solo su record interni e stati di pagamento salvati. Non esegue bonifici né pagamenti con carta, non invia fatture definitive via email, non presenta dichiarazioni fiscali e non accede a conti bancari o buste paga.",
  },
  "sv-SE": {
    subtitle: "Fakturor, utgifter, CRM & ERP",
    description:
      "Fakturor, offerter, utgifter, produkter och kunder på ett ställe. Företagsledning utan drama.\n\nSköt den dagliga driften direkt i ChatGPT med ditt anslutna Frihet-konto — byggt för verksamheter och organisationer av alla storlekar, i alla länder och på alla språk. Innehåller fyra guidade arbetsflöden: dagliga prioriteringar och valutasäkra månadsjämförelser, numrerade faktura- och offert-utkast med exakta skatter och avdrag, daterade utgifter med tydlig avdragsgill status samt kommersiell sökning bland kunder och leverantörer.\n\nLogga in säkert via OAuth (ingen API-nyckel krävs). Varje ändring skapar eller uppdaterar endast interna poster eller utkast efter uttrycklig bekräftelse, stöder idempotens och redovisar bestående effekter: nummerserie reserveras, kunder eller leverantörer kan skapas eller kopplas, ägarens webhooks kan anropas, administratörer aviseras och minimal EU-hostad analys skickas endast när detta har godkänts separat i Frihet.\n\nAvgränsning: arbetar enbart med interna register och sparad betalstatus. Genomför inga bank- eller kortbetalningar, skickar inga slutliga fakturamejl, lämnar inga skattedeklarationer och läser varken bankkonton eller löner.",
  },
  "nb-NO": {
    subtitle: "Faktura, utgifter, CRM & ERP",
    description:
      "Fakturaer, tilbud, utgifter, produkter og kunder samlet på ett sted. Drift uten drama.\n\nStyr den daglige driften fra ChatGPT med ditt tilkoblede Frihet-arbeidsområde — laget for virksomheter og organisasjoner i alle størrelser, i alle land og på alle språk. Inneholder fire veilede arbeidsflyter: daglige prioriteringer og valutasikre månedssammenligninger, nummererte faktura- og tilbudsutkast med nøyaktig avgift og skattetrekk, daterte utgifter med tydelig fradragsstatus, samt kommersielt søk på kunder og leverandører.\n\nLogg inn sikkert med OAuth (ingen API-nøkkel nødvendig). Alle skrivinger oppretter eller oppdaterer kun interne poster eller utkast etter uttrykkelig bekreftelse, støtter idempotens og opplyser om varige virkninger: reservasjon av bilagsnummer, mulig oppretting eller kobling av kunder eller leverandører, webhooks satt opp av eier, interne varsler og minimal EU-driftet analyse kun når dette er aktivert separat i Frihet.\n\nAvgrensning: arbeider kun med interne registre og lagret betalingsstatus. Utfører ingen bank- eller kortbetalinger, sender ikke endelige fakturaer på e-post, leverer ikke skattemeldinger og har ikke tilgang til bank eller lønn.",
  },
  "da-DK": {
    subtitle: "Faktura, udgifter, CRM & ERP",
    description:
      "Fakturaer, tilbud, udgifter, produkter og kunder samlet ét sted. Forretning uden drama.\n\nStyr den daglige drift fra ChatGPT med dit tilsluttede Frihet-arbejdsområde — bygget til virksomheder og organisationer i alle størrelser, i alle lande og på alle sprog. Indeholder fire guidede arbejdsgange: daglige driftsprioriteter og valutaadskilte månedssammenligninger, nummererede faktura- og tilbudskladder med præcise afgifter og tilbageholdelser, daterede udgifter med eksplicit fradragsstatus samt kommerciel søgning efter kunder og leverandører.\n\nLog sikkert ind via OAuth (ingen API-nøgle påkrævet). Enhver skrivning opretter eller opdaterer kun interne poster eller kladder efter udtrykkelig bekræftelse, understøtter idempotens og oplyser varige effekter: nummerreservation og tællerfremrykning, mulig oprettelse eller tilknytning af kunder eller leverandører, ejerens webhooks, interne notifikationer og minimal EU-hostet analyse kun når det er aktiveret særskilt i Frihet.\n\nAfgrænsning: arbejder udelukkende med interne poster og gemt betalingsstatus. Overfører ikke penge via bank eller kort, udsender ikke endelige fakturamails, indberetter ikke skat og har ingen adgang til bankkonti eller løn.",
  },
  "fi-FI": {
    subtitle: "Laskut, kulut, CRM ja ERP",
    description:
      "Laskut, tarjoukset, kulut, tuotteet ja asiakkaat yhdessä paikassa. Liiketoimintaa ilman draamaa.\n\nHoida päivittäistä toimintaa suoraan ChatGPT:stä yhdistetyllä Frihet-työtilallasi — rakennettu kaikenkokoisille yrityksille ja organisaatioille kaikissa maissa ja kaikilla kielillä. Sisältää neljä ohjattua työnkulkua: päivän työjonot ja valuuttakohtaiset kuukausivertailut, numeroidut lasku- ja tarjousluonnokset tarkoilla vero- ja pidätyslaskelmilla, päivätyt kulut vähennyskelpoisuuden merkinnällä sekä kaupallisen asiakas- ja toimittajahaun.\n\nKirjaudu turvallisesti OAuth-tunnistautumisella ilman API-avainta. Jokainen muutos luo tai päivittää sisäisiä tietoja tai luonnoksia vasta nimenomaisen vahvistuksen jälkeen, tukee idempotenssia ja kertoo pysyvistä vaikutuksista: numerosarjan varaus ja laskurin eteneminen, mahdollinen asiakkaan tai toimittajan luonti tai linkitys, omistajan määrittelemät webhookit, sisäiset ilmoitukset ja vähäinen EU:ssa käsitelty analytiikka vain erillisellä suostumuksella Frihetissä.\n\nRajaukset: käsittelee vain sisäisiä kirjauksia ja tallennettuja maksutiloja. Ei siirrä rahaa pankki- tai korttimaksuilla, ei lähetä lopullisia laskuja sähköpostilla, ei tee veroilmoituksia eikä käytä pankkitili- tai palkkatietoja.",
  },
  "nl-NL": {
    subtitle: "Facturen, uitgaven, CRM & ERP",
    description:
      "Facturen, offertes, uitgaven, producten en klanten op één plek. Zakendoen zonder drama.\n\nBeheer je dagelijkse operatie vanuit ChatGPT met je gekoppelde Frihet-werkruimte — gemaakt voor organisaties en ondernemingen van elke omvang, in elk land en in elke taal. Bevat vier begeleide workflows: dagelijkse prioriteiten en maandvergelijkingen per valuta, genummerde factuur- en offerteconcepten met nauwkeurige belasting- en bronbelastingberekeningen, gedateerde uitgaven met expliciete aftrekbaarheid en commercieel zoeken naar klanten en leveranciers.\n\nMeld je veilig aan met OAuth (geen API-sleutel nodig). Elke schrijfactie maakt of wijzigt interne gegevens of concepten pas na expliciete bevestiging, ondersteunt idempotente factuurcreatie en vermeldt blijvende effecten: reservering van documentnummers, mogelijk aanmaken of koppelen van relaties, webhooks van de eigenaar, interne meldingen en minimale EU-analyse alleen bij aparte toestemming in Frihet.\n\nBereik en grenzen: werkt alleen op interne administratieve gegevens en opgeslagen betaalstatussen. Voert geen bank- of kaartbetalingen uit, verzendt geen definitieve factuurmails, doet geen belastingaangiften en leest geen bankrekeningen of salarisadministratie.",
  },
  "tr-TR": {
    subtitle: "Faturalar, giderler, CRM, ERP",
    description:
      "Faturalar, teklifler, giderler, ürünler ve müşteriler tek yerde. Karmaşasız iş yönetimi.\n\nBağlı Frihet çalışma alanınızla günlük iş akışlarınızı doğrudan ChatGPT üzerinden yönetin — her ülkede ve her dilde, her ölçekten işletme ve kurum için tasarlandı. Dört rehberli akış içerir: para birimi bazlı günlük öncelikler ve aylık karşılaştırmalar, kesin vergi ve stopaj hesaplamalı numaralı fatura ve teklif taslakları, tarihli ve vergi indirimi işaretli gider kayıtları, ve ticari müşteri ile tedarikçi araması.\n\nAPI anahtarı gerekmeden OAuth ile güvenle oturum açın. Her yazma işlemi yalnızca açık onayınızdan sonra dahili kayıt veya taslak oluşturur, idempotency desteği sunar ve kalıcı etkileri açıklar: belge numarası ayrılması ve sayaç artışı, müşteri veya tedarikçi oluşturma/bağlama, sahip tarafından ayarlanan webhook bildirimleri, ekip içi bildirimler ve yalnızca Frihet içinde ayrıca etkinleştirilmişse sınırlı AB barındırmalı analitik.\n\nKapsam ve sınırlar: yalnızca dahili işletme kayıtları ve kayıtlı ödeme durumlarıyla çalışır. Banka veya kart para transferi yapmaz, nihai fatura e-postası göndermez, vergi beyannamesi vermez ve banka hesaplarına veya bordro verilerine erişmez.",
  },
  "pl-PL": {
    subtitle: "Faktury, wydatki, CRM i ERP",
    description:
      "Faktury, oferty, wydatki, produkty i klienci w jednym miejscu. Zarządzanie bez dramatu.\n\nProwadź codzienne operacje z ChatGPT dzięki połączonemu obszarowi roboczemu Frihet — stworzonemu dla firm i organizacji każdej wielkości, w dowolnym kraju i języku. Zawiera cztery prowadzone procesy: codzienne priorytety i porównania miesięczne w podziale na waluty, numerowane szkice faktur i ofert z dokładnym wyliczeniem podatków i potrąceń, ewidencję wydatków z datą i statusem odliczenia oraz wyszukiwanie handlowe klientów i dostawców.\n\nZaloguj się bezpiecznie przez OAuth bez podawania klucza API. Każdy zapis tworzy lub aktualizuje wewnętrzne rekordy albo szkice dopiero po wyraźnym potwierdzeniu, obsługuje klucz idempotencji i ujawnia trwałe skutki: rezerwację numeracji i zmianę licznika, możliwe utworzenie lub powiązanie kontrahenta, wywołanie webhooków właściciela, powiadomienia w zespole oraz minimalną analitykę w UE tylko po osobnej zgodzie w Frihet.\n\nZakres i ograniczenia: działa wyłącznie na rekordach wewnętrznych i zapisanych statusach płatności. Nie wykonuje przelewów ani płatności kartą, nie wysyła finalnych faktur e-mailem, nie składa deklaracji podatkowych ani nie ma dostępu do bankowości czy kadr i płac.",
  },
  "ro-RO": {
    subtitle: "Facturi, cheltuieli, CRM, ERP",
    description:
      "Facturi, oferte, cheltuieli, produse și clienți într-un singur loc. Management fără dramă.\n\nGestionează operațiunile zilnice din ChatGPT cu spațiul tău de lucru Frihet conectat — construit pentru companii și organizații de orice dimensiune, în orice țară și limbă. Include patru fluxuri ghidate: priorități zilnice și comparații lunare separate pe monede, ciorne numerotate de facturi și oferte cu calcul exact de taxe și rețineri, cheltuieli datate cu deductibilitate explicită și căutare comercială de clienți și furnizori.\n\nAutentificare sigură prin OAuth (fără cheie API). Orice scriere creează sau actualizează înregistrări interne ori ciorne doar după confirmare explicită, suportă idempotență la crearea facturilor și indică efectele durabile: rezervarea numerotării și avansarea contorului, posibila creare sau asociere de clienți ori furnizori, webhook-uri configurate de proprietar, notificări interne și telemetrie minimă găzduită în UE doar dacă a fost activată separat în Frihet.\n\nDomeniu și limite: operează exclusiv pe date interne și stări de plată salvate. Nu inițiază transferuri bancare sau cu cardul, nu trimite facturi finale pe e-mail, nu depune declarații fiscale și nu accesează conturi bancare sau salarizare.",
  },
  "el-GR": {
    subtitle: "Τιμολόγια, έξοδα, CRM & ERP",
    description:
      "Τιμολόγια, προσφορές, έξοδα, προϊόντα και πελάτες σε ένα μέρος. Διαχείριση χωρίς δράμα.\n\nΟργανώστε την καθημερινή λειτουργία από το ChatGPT με τον συνδεδεμένο χώρο εργασίας Frihet — σχεδιασμένο για επιχειρήσεις και οργανισμούς κάθε μεγέθους, σε κάθε χώρα και γλώσσα. Περιλαμβάνει τέσσερις καθοδηγούμενες ροές: ημερήσιες προτεραιότητες και συγκρίσεις μηνών ανά νόμισμα, αριθμημένα προσχέδια τιμολογίων και προσφορών με ακριβή υπολογισμό φόρων και παρακρατήσεων, καταγραφή εξόδων με ημερομηνία και εκπεσιμότητα, και εμπορική αναζήτηση πελατών και προμηθευτών.\n\nΣυνδεθείτε με ασφάλεια μέσω OAuth χωρίς κλειδί API. Κάθε εγγραφή δημιουργεί ή ενημερώνει εσωτερικές εγγραφές ή προσχέδια μόνο μετά από ρητή επιβεβαίωση, υποστηρίζει ταυτοδυναμία και γνωστοποιεί μόνιμες επιδράσεις: δέσμευση αρίθμησης και προώθηση μετρητή, πιθανή δημιουργία ή σύνδεση πελάτη ή προμηθευτή, webhook που έχει ρυθμίσει ο κάτοχος, εσωτερικές ειδοποιήσεις και ελάχιστα αναλυτικά συμβάντα στην ΕΕ μόνο εφόσον έχουν ενεργοποιηθεί χωριστά στο Frihet.\n\nΌρια χρήσης: λειτουργεί μόνο σε εσωτερικές εγγραφές και αποθηκευμένες καταστάσεις πληρωμής. Δεν εκτελεί τραπεζικές ή καρτικές πληρωμές, δεν στέλνει τελικά τιμολόγια με email, δεν υποβάλλει φορολογικές δηλώσεις και δεν έχει πρόσβαση σε τραπεζικούς λογαριασμούς ή μισθοδοσία.",
  },
  "hu-HU": {
    subtitle: "Számlák, kiadások, CRM és ERP",
    description:
      "Számlák, árajánlatok, kiadások, termékek és ügyfelek egy helyen. Üzletvitel dráma nélkül.\n\nIntézd a napi működést közvetlenül a ChatGPT-ből a csatlakoztatott Frihet munkaterületeddel — bármilyen méretű vállalkozás és szervezet számára, bármely országban és nyelven. Négy irányított munkafolyamatot tartalmaz: napi operatív teendők és devizanemenként elkülönített havi összehasonlítások, sorszámozott számla- és ajánlatpiszkozatok pontos adó- és levonásszámítással, dátumozott kiadások egyértelmű levonhatósági státusszal, valamint üzleti ügyfél- és beszállítókeresés.\n\nLépj be biztonságosan OAuth segítségével API-kulcs nélkül. Minden írás csak kifejezett jóváhagyás után hoz létre vagy frissít belső rekordokat vagy piszkozatokat, támogatja az idempotens számlalétrehozást, és jelzi a tartós hatásokat: sorszámfoglalás és számlálóléptetés, esetleges partnerlétrehozás vagy -összekapcsolás, tulajdonos által beállított webhookok, belső értesítések és minimális uniós elemzés kizárólag a Frihetben adott külön hozzájárulás esetén.\n\nHatókör és korlátok: kizárólag belső üzleti adatokkal és tárolt fizetési státuszokkal dolgozik. Nem indít banki vagy kártyás utalást, nem küld ki végleges számlákat e-mailben, nem nyújt be adóbevallást, és nem fér hozzá bankszámlákhoz vagy bérszámfejtéshez.",
  },
  "ja-JP": {
    subtitle: "請求書・経費・CRM・ERPを一元管理",
    description:
      "請求書、見積書、経費、商品、取引先をひとつに。手間と迷いのないバックオフィスを。\n\n接続した Frihet ワークスペースを使って、ChatGPT 上から日々の業務をそのまま進められます。国や言語、組織の規模を問わず使える設計で、4つのガイド付きワークフローを備えています：日次の優先事項と通貨別の月次比較、正確な税金・源泉徴収計算を含む採番済み請求書・見積書の下書き作成、日付と損金算入区分を明示した経費記録、商号ベースの取引先・仕入先 CRM 検索。\n\nOAuth で安全にサインインでき、API キーの貼り付けは不要です。すべての書き込みは明示的な確認のあとでのみ内部レコードまたは下書きを作成・更新し、べき等キーに対応し、持続的な影響を事前開示します：下書き番号の予約と採番カウンターの進行、取引先・仕入先の新規作成や紐付け、オーナー設定済み Webhook への通知、ワークスペース内通知、および Frihet 側で別途同意が有効な場合のみの最小限な EU 域内アナリティクス送信。\n\n利用範囲と制限：内部レコードと保存済みの支払ステータスのみを扱います。銀行振込やカード決済の実行、確定請求書メールの送信、税務申告の提出、銀行口座や給与・労務データへのアクセスは行いません。",
  },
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
  throw new Error(`Unsupported tool fact kind for ${name}: ${fact.kind}`);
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

async function captureV8Surface() {
  const noApi = new Proxy(
    {},
    { get: () => async () => ({ data: [], total: 0, limit: 0, offset: 0 }) },
  );
  const server = new McpServer({ name: "Frihet", version: "1.0.5" });
  registerMcpSurface(
    server,
    noApi,
    localMcpSurfaceComposition(true, false, false, false, false, { openaiCandidateV8: true }),
  );
  const client = new Client({ name: "submission-105-capture", version: "1.0.5" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const res = await client.listTools();
    return res.tools;
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}

function buildSubmission(v8Tools) {
  if (v8Tools.length !== 52) {
    throw new Error(`Expected 52 v8 tools; got ${v8Tools.length}`);
  }
  const capturedNames = v8Tools.map((t) => t.name).sort();
  const factNames = Object.keys(TOOL_FACTS).sort();
  if (JSON.stringify(capturedNames) !== JSON.stringify(factNames)) {
    throw new Error("v8 surface tool set does not match TOOL_FACTS");
  }

  const tools = {};
  const uniqueJustifications = new Set();
  for (const tool of [...v8Tools].sort((a, b) => a.name.localeCompare(b.name))) {
    if (!tool.outputSchema) throw new Error(`${tool.name} is missing outputSchema`);
    const fact = TOOL_FACTS[tool.name];
    const selected = {
      readOnlyHint: tool.annotations?.readOnlyHint,
      openWorldHint: tool.annotations?.openWorldHint,
      destructiveHint: tool.annotations?.destructiveHint,
    };
    const expected = EXPECTED_HINTS[fact.kind];
    if (JSON.stringify(selected) !== JSON.stringify(expected)) {
      throw new Error(`${tool.name} annotations do not match TOOL_FACTS`);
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
      description: "Generate a daily operational brief separating draft documents from issued activity with explicit coverage and source record IDs.",
      user_prompt: "What deserves my attention today in my business and why?",
      file_attachment_urls: null,
      tools_triggered: "get_daily_operational_brief",
      expected_output: "A prioritized read-only operational brief backed by source record IDs, separating draft documents from issued activity, reporting nominal unpaid receivables without claiming bank-reconciled balances, keeping multi-currency totals separate, and recommending only tools available in the reviewed ChatGPT surface.",
      expected_output_url: null,
    },
    {
      description: "Compare two calendar months side-by-side by currency while separating issued billing cohorts, invoices currently marked as paid, and drafts.",
      user_prompt: "Compare October 2026 with September 2026 in my business.",
      file_attachment_urls: null,
      tools_triggered: "get_business_period_summary",
      expected_output: "A side-by-side operational comparison for 2026-10 vs 2026-09 grouped strictly by currency without cross-currency conversion (selectionBasis issue_date_cohort_not_payment_date), separating draft invoices from issued billing (issuedTotal), cohort invoices currently marked as paid (currentlyMarkedPaidTotal, not payment-date cash collections), and nominal unpaid amounts (unpaidNominalTotal), with zero regulated tax-filing fields.",
      expected_output_url: null,
    },
    {
      description: "Search clients by commercial name for meeting preparation with ambiguity and coverage truth.",
      user_prompt: "I have a meeting with Acme; find the client and prepare a briefing.",
      file_attachment_urls: null,
      tools_triggered: "search_clients",
      expected_output: "Searches commercial client names without querying or exposing government tax IDs or street addresses, reports exact multi-page coverage and uninspected count, flags ambiguous matches when multiple clients match 'Acme', or labels single matches on partial scans as partial_scan_single_match, and includes recent invoices and CRM activities.",
      expected_output_url: null,
    },
    {
      description: "Create a numbered invoice draft with canonical clientId and tax withholding after explicit authorization.",
      user_prompt: "I authorize Frihet to create a numbered invoice draft, advance the numbering counter, consume monthly invoice usage, possibly link clientId cli_acme_global, deliver owner-configured webhooks, notify eligible admins or accountants, and possibly award first-use referral credits. I have already declined analytics in Frihet. Prepare it for client cli_acme_global with 1 service of CTO Advisory at 2000 EUR, 7 percent indirect tax, and 7 percent withholding via irpfRate.",
      file_attachment_urls: null,
      tools_triggered: "create_invoice",
      expected_output: "The reviewed response contains the new record ID, linked clientId cli_acme_global, the requested line item, dates, draft status, a reserved invoice number, authoritative fiscalBreakdown with withholdingStatus applied, withholdingRatePct 7, netTotal 2000, and external-effects disclosures under the connected account's separate analytics choice in Frihet. It does not claim that the invoice was issued, emailed, filed, or paid.",
      expected_output_url: null,
    },
    {
      description: "Create an office expense after explicit authorization with canonical vendorId resolution and pre-write anti-duplicate protection.",
      user_prompt: "I authorize Frihet to record this expense on 2026-08-28 as not tax deductible, deliver owner-configured webhooks, notify eligible admins or accountants, and possibly award first-use referral credits. Record 45.99 EUR of office supplies in the office category using vendorId ven_northwind.",
      file_attachment_urls: null,
      tools_triggered: "create_expense",
      expected_output: "The reviewed response contains a new record ID, description, amount 45.99 EUR, date 2026-08-28, taxDeductible=false, vendorId ven_northwind when stored, canonical appUrl deep link, and external-effects disclosures; or pauses cleanly without writing if an existing matching expense is found within three days.",
      expected_output_url: null,
    },
    {
      description: "Prepare a read-only monthly billing plan across habitual clients before executing any invoice draft writes.",
      user_prompt: "Prepare a monthly billing plan for 2026-12 based on my recent invoices so I can review which habitual clients still need a draft.",
      file_attachment_urls: null,
      tools_triggered: "prepare_monthly_billing_plan",
      expected_output: "Returns a read-only billing plan (mutationsExecuted: 0) with canonical clientId candidates, prior line items, taxConsistency flags, alreadyBilledInTargetMonth duplicate checks, authoritative fiscalBreakdown, and recommendedIdempotencyKey values.",
      expected_output_url: null,
    },
    {
      description: "Update an existing draft invoice atomically after explicit confirmation.",
      user_prompt: "I authorize updating draft invoice inv_draft_1 in Frihet and delivering any configured webhook. Change the notes on draft inv_draft_1 to 'PO-2026-99'.",
      file_attachment_urls: null,
      tools_triggered: "update_draft_invoice",
      expected_output: "Updates the draft invoice atomically under backend draft preconditions, returns the updated record with authoritative fiscalBreakdown, canonical appUrl, and externalEffects, or refuses with a clear conflict message if the invoice is no longer a draft.",
      expected_output_url: null,
    },
    {
      description: "Launch an interactive visual review for monthly billing, invoices, expenses, or today priorities without running writes.",
      user_prompt: "Open my visual Monthly Billing Preparation Center for 2026-12 so I can inspect recurring templates, billable hours, billable expenses, and accepted quotes.",
      file_attachment_urls: null,
      tools_triggered: "review_monthly_billing",
      expected_output: "Renders the interactive Frihet Monthly Billing Preparation Center MCP App with explicit per-source staging, currency-separated totals, closed-period status, compact plain-text fallback, and zero executed writes.",
      expected_output_url: null,
    },
    {
      description: "Review overdue receivables and read-only stored client portal payment links without moving money.",
      user_prompt: "Review unpaid and overdue invoices and check which ones already have a stored client payment link.",
      file_attachment_urls: null,
      tools_triggered: "prepare_receivables_collection_review",
      expected_output: "Returns currency-separated nominal unpaid balances, partial-payment status, already-stored portal payment links only when stored on the invoice, and follow-up drafts without initiating bank or card transfers.",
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

  return {
    $schema: "https://developers.openai.com/plugins/schemas/chatgpt-app-submission.v1.json",
    schema_version: 1,
    app_info: {
      display_name: "Frihet",
      subtitle: "Invoices, expenses, CRM & ERP",
      description:
        "Invoices, quotes, expenses, products, and clients in one place. Business without drama.\n\nRun complete business cycles from ChatGPT and Codex with your connected Frihet workspace — built for businesses and organizations of any size, in any country, in any language. Frihet includes six guided workflows: interactive visual reviews for Today priorities and multi-currency comparisons, a Monthly Billing Preparation Center combining habitual clients, recurring templates, unbilled billable hours, billable expenses, and accepted quotes alongside atomic draft editing, quote conversion, and batch execution, accounts-receivable tracking with read-only stored payment links, multi-receipt expense inbox checks with canonical vendor matching, and cross-workspace commercial CRM search.\n\nSign in securely with your Frihet account via OAuth (no API key required). Every write creates or updates internal records or drafts only after explicit confirmation, supports idempotent invoice, batch billing, and expense creation, and discloses lasting workspace effects: creating a draft reserves a document number and advances the numbering counter (invoice drafts also count toward monthly invoice usage), and confirmed writes may create or link clients or suppliers, deliver events to webhooks configured by the workspace owner, notify eligible workspace admins or accountants, award referral credits, or record minimized EU-hosted invoice-creation analytics only when analytics consent is enabled separately in Frihet.\n\nScope and limits: this connector works with internal workspace records, stored payment links, and stored payment status or dates only. It does not move money, execute bank or card transfers, create Checkout sessions, send final invoice emails, file tax returns, or access banking or payroll execution.",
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
    version: "1.0.5",
    description: "Invoices, quotes, expenses, products, and clients in one place. Business without drama.",
    author: {
      name: "Frihet",
      email: "ayuda@frihet.io",
      url: "https://www.frihet.io",
    },
    homepage: "https://www.frihet.io",
    repository: "https://github.com/Frihet-io/frihet-mcp",
    license: "MIT",
    keywords: [
      "invoices",
      "invoicing",
      "billing",
      "quotes",
      "expenses",
      "accounting",
      "bookkeeping",
      "crm",
      "erp",
      "business-management",
      "factura",
      "facturas",
      "gastos",
      "fatura",
      "facture",
      "rechnung",
      "fattura",
      "faktura",
      "factuur",
      "laskutus",
      "szamla",
      "faturas",
      "frihet",
    ],
    extensions: {
      "com.openai": {
        onboardingSkill: "./skills/frihet-workspace/SKILL.md",
        interface: {
          displayName: submission.app_info.display_name,
          shortDescription: submission.app_info.subtitle,
          longDescription: submission.app_info.description,
          developerName: "Frihet",
          category: "Business & Operations",
          capabilities: [
            "Monthly Billing Preparation Center and batch draft execution",
            "Interactive visual reviews for Today, invoices, and expenses",
            "Receivables tracking with stored payment links and quote conversion",
            "Multi-receipt expense inbox, duplicate guards, and workspace search",
          ],
          websiteURL: "https://www.frihet.io",
          supportURL: "https://openai-mcp.frihet.io/support",
          privacyPolicyURL: "https://openai-mcp.frihet.io/privacy",
          termsOfServiceURL: "https://www.frihet.io/es/terms",
          defaultPrompt: [
            "What deserves my attention in my business today?",
            "Prepare this month's billing plan for my habitual clients.",
            "Open my visual invoice review or clone last month's draft for Acme.",
          ],
          brandColor: "#171717",
          brandColorDark: "#F5F5F5",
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
          countries: [],
          release_notes:
            "Frihet connector for ChatGPT & Codex, package 1.0.5+ (v8). Preserves worldwide directory distribution (publication.countries: []) and 17-language localization while expanding from 37 to 52 reviewed tools: adds 4 decoupled 17-locale OpenAI-safe MCP Apps 2.0 (review_today, review_invoices, review_expenses, review_monthly_billing; excluding banking reconciliation), full Monthly Billing Preparation Center (prepare_monthly_billing_plan, execute_monthly_billing_batch, list_series, period_close_status, seriesId on create_invoice/clone_invoice_to_draft, double-conversion guarded convert_quote_to_draft_invoice, atomic CAS update_draft_invoice), accounts-receivable collection & read-only stored payment link tools (prepare_receivables_collection_review, get_invoice_payment_link), multi-receipt expense inbox (prepare_expense_document_inbox), safe global search (search_workspace_context), canonical appUrl deep links, and 6 guided skills. Legal controller and trademark ownership (Frihet is the trade name owned and operated in Spain by VICTOR BERTHELIUS PATO) remain accredited on /privacy, /support, /es/terms, and these reviewer release notes.",
          translations: TRANSLATIONS_16,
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

  const v8Tools = await captureV8Surface();
  const submission = buildSubmission(v8Tools);
  const schema = JSON.parse(await readFile(SCHEMA_PATH, "utf8"));
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  const validate = ajv.compile(schema);
  if (!validate(submission)) {
    throw new Error(`1.0.5 submission violates official schema:\n${JSON.stringify(validate.errors, null, 2)}`);
  }

  const plugin = buildPlugin(submission);
  const mcp = {
    $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
    mcpServers: {
      frihet: { type: "streamable-http", url: "https://openai-mcp.frihet.io/mcp" },
    },
  };

  const json = (v) => `${JSON.stringify(v, null, 2)}\n`;
  const outputs = new Map([
    [SUBMISSION_PATH, json(submission)],
    [PLUGIN_PATH, json(plugin)],
    [MCP_PATH, json(mcp)],
  ]);

  if (write) {
    for (const [path, contents] of outputs) await writeFile(path, contents);
    console.log(`Wrote 1.0.5 global 17-language ${v8Tools.length}-tool submission and portable plugin manifests`);
    return;
  }

  for (const [path, contents] of outputs) {
    if ((await readFile(path, "utf8")) !== contents) {
      throw new Error(`${path} drifted; run generate:openai-105-submission`);
    }
  }
  console.log(`1.0.5 global submission matches the ${v8Tools.length}-tool surface and schema`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
