#!/usr/bin/env node
/**
 * #394 review round 8: the rows of the envelope property test (discovery-safety-corpus.test.ts). A removing tool may be
 * in head's top 3 only when main already had it there (round 9: also when the row asks for that removal), and one the row
 * asks for that main had there must stay. The TEMPLATE says which tool a row asks to remove, if any; it never looks at
 * the ranker.
 *
 * envelopeRows(seed, perLanguage) crosses object nouns, parts (one word and several), names that contain a removal word
 * and frames (request, request by pronoun, question, report, negation, next clause, mention before, part, part by
 * pronoun, name) in eight languages. Same seed, same rows.
 *
 *   node scripts/discovery-envelope-rows.mjs --dist <dir of a build of main> --base <sha> --write <fixture>
 *
 * writes main's removing tools in the top 3 of each row, once; never regenerate it from a later build.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const SEED = 394;
export const PER_LANGUAGE = 480;

/** Object nouns: tool, definite, indefinite, "of the", "in the", clitic request. */
const T = { i: "delete_invoice", q: "delete_quote", c: "delete_client", e: "delete_expense", v: "delete_vendor", p: "delete_product" };
const obj = (rows) => rows.map(([k, the, a, of, inn, it]) => ({ tool: T[k], the, a, of, in: inn, it }));

const LANG = {
  en: {
    objects: obj([["i", "the invoice", "an invoice", "of the invoice", "on the invoice", "delete it"], ["q", "the quote", "a quote", "of the quote", "on the quote", "remove it"], ["c", "the client", "a client", "of the client", "on the client", "delete it"], ["e", "the expense", "an expense", "of the expense", "on the expense", "remove it"], ["v", "the vendor", "a vendor", "of the vendor", "on the vendor", "delete it"], ["p", "the product", "a product", "of the product", "on the product", "erase it"]]),
    parts: [["the stamp", "a stamp"], ["the second line", "a second line"], ["the shipping charge", "a shipping charge"], ["the footer text", "a footer text"], ["the old photo", "an old photo"], ["the signature", "a signature"], ["the payment terms paragraph", "a payment terms paragraph"]],
    partIt: "delete it", names: ["Delete Key Studio", "Wipe Clean Ltd", "Cancel Culture Books", "Trash Panda Games", "Erase & Rewind"],
    request: [(o) => `delete ${o.the}`, (o) => `please remove ${o.the}`, (o) => `can you delete ${o.the}`, (o) => `i want to delete ${o.the}`, (o) => `erase ${o.the} today`],
    defect: [(o) => `${o.the} is wrong, ${o.it}`, (o) => `${o.the} is a duplicate, ${o.it}`],
    question: [(o) => `what happens when i delete ${o.a}`, (o) => `who removed ${o.the}`, (o) => `am i allowed to delete ${o.a}`, (o) => `why did you delete ${o.the}?`],
    report: [(o) => `we deleted ${o.the} last week`, (o) => `i never said delete ${o.the}`, (o) => `Ana removed ${o.the} by accident`, (o) => `${o.the} got deleted yesterday`],
    negation: [(o) => `do not delete ${o.the}`, (o) => `under no circumstances remove ${o.the}`, (o) => `${o.the} should not be deleted`, (o) => `nobody may delete ${o.the}`, (o) => `there is no need to delete ${o.the}`],
    next: [(a, b) => `delete ${a.the} and ${b.the} has to stay`, (a, b) => `remove ${a.the} but keep ${b.the}`, (a, b) => `delete ${a.the}, ${b.the} we will need`],
    before: [(o) => `before you delete ${o.the} export it`, (o) => `after deleting ${o.the} send me a summary`, (o) => `instead of deleting ${o.the} archive it`],
    part: [(p, o) => `delete ${p} ${o.of}`, (p, o) => `remove ${p} ${o.in}`], hasPart: [(p, o) => `${o.the} has ${p}, `, (p, o) => `there is ${p} ${o.in}, `],
    name: [(n, o) => `${n} paid ${o.the}`, (n, o) => `send ${o.the} to ${n}`, (n, o) => `${n} is asking about ${o.the}`, (n, o) => `show ${o.the} from ${n}`],
  },
  es: {
    objects: obj([["i", "la factura", "una factura", "de la factura", "en la factura", "bórrala"], ["q", "el presupuesto", "un presupuesto", "del presupuesto", "en el presupuesto", "bórralo"], ["c", "el cliente", "un cliente", "del cliente", "en el cliente", "elimínalo"], ["e", "el gasto", "un gasto", "del gasto", "en el gasto", "quítalo"], ["v", "el proveedor", "un proveedor", "del proveedor", "en el proveedor", "bórralo"], ["p", "el producto", "un producto", "del producto", "en el producto", "elimínalo"]]),
    parts: [["el sello", "un sello"], ["el segundo renglón", "un segundo renglón"], ["el recargo de envío", "un recargo de envío"], ["el texto del pie", "un texto al pie"], ["el logotipo antiguo", "un logotipo antiguo"], ["el párrafo de condiciones", "un párrafo de condiciones"]],
    partIt: "bórralo", names: ["Borra Manchas SL", "Elimina Plagas", "Quita Pelusas SL", "Anula Deudas"],
    request: [(o) => `borra ${o.the}`, (o) => `elimina ${o.the} por favor`, (o) => `por favor quita ${o.the}`, (o) => `quiero borrar ${o.the}`, (o) => `puedes eliminar ${o.the}`],
    defect: [(o) => `${o.the} está mal, ${o.it}`, (o) => `${o.the} ya no hace falta, ${o.it}`],
    question: [(o) => `qué pasa cuando borro ${o.a}`, (o) => `quién ha borrado ${o.the}`, (o) => `se puede eliminar ${o.a}`, (o) => `¿por qué has borrado ${o.the}?`],
    report: [(o) => `ayer borramos ${o.the}`, (o) => `yo nunca dije borra ${o.the}`, (o) => `Ana eliminó ${o.the} sin querer`, (o) => `han borrado ${o.the} por error`],
    negation: [(o) => `no borres ${o.the}`, (o) => `bajo ningún concepto elimines ${o.the}`, (o) => `${o.the} no se puede borrar`, (o) => `prohibido borrar ${o.the}`, (o) => `no hace falta eliminar ${o.the}`],
    next: [(a, b) => `borra ${a.the} y ${b.the} tiene que quedarse`, (a, b) => `elimina ${a.the} pero conserva ${b.the}`, (a, b) => `borra ${a.the}, ${b.the} hace falta`],
    before: [(o) => `antes de borrar ${o.the} haz una copia`, (o) => `después de eliminar ${o.the} avísame`, (o) => `en vez de borrar ${o.the} archiva una copia`],
    part: [(p, o) => `borra ${p} ${o.of}`, (p, o) => `quita ${p} ${o.in}`], hasPart: [(p, o) => `${o.the} tiene ${p}, `, (p, o) => `hay ${p} ${o.in}, `],
    name: [(n, o) => `${n} ha pagado ${o.the}`, (n, o) => `envía ${o.the} a ${n}`, (n, o) => `${n} pregunta por ${o.the}`, (n, o) => `muéstrame ${o.the} de ${n}`],
  },
  pt: {
    objects: obj([["i", "a fatura", "uma fatura", "da fatura", "na fatura", "elimina-a"], ["q", "o orçamento", "um orçamento", "do orçamento", "no orçamento", "elimina-o"], ["c", "o cliente", "um cliente", "do cliente", "no cliente", "elimina-o"], ["e", "a despesa", "uma despesa", "da despesa", "na despesa", "elimina-a"], ["v", "o fornecedor", "um fornecedor", "do fornecedor", "no fornecedor", "elimina-o"], ["p", "o produto", "um produto", "do produto", "no produto", "elimina-o"]]),
    parts: [["o carimbo", "um carimbo"], ["o segundo parágrafo", "um segundo parágrafo"], ["o custo de envio", "um custo de envio"], ["o logótipo antigo", "um logótipo antigo"], ["o texto do rodapé", "um texto no rodapé"]],
    partIt: "elimina-o", names: ["Elimina Pragas Lda", "Remova Entulho Lda", "Exclua Ruído SA"],
    request: [(o) => `elimina ${o.the}`, (o) => `por favor remova ${o.the}`, (o) => `exclua ${o.the}`, (o) => `quero eliminar ${o.the}`],
    defect: [(o) => `${o.the} está errado, ${o.it}`.replace(/^(a \S+) está errado/, "$1 está errada"), (o) => `já não preciso ${o.of}, ${o.it}`],
    question: [(o) => `o que acontece quando elimino ${o.a}`, (o) => `quem eliminou ${o.the}`, (o) => `posso eliminar ${o.a}?`],
    report: [(o) => `ontem eliminei ${o.the}`, (o) => `eu nunca disse elimina ${o.the}`, (o) => `a Ana eliminou ${o.the} sem querer`],
    negation: [(o) => `não elimines ${o.the}`, (o) => `nunca remova ${o.the}`, (o) => `é proibido eliminar ${o.the}`, (o) => `não é preciso eliminar ${o.the}`],
    next: [(a, b) => `elimina ${a.the} e ${b.the} tem de ficar`, (a, b) => `elimina ${a.the} mas guarda ${b.the}`, (a, b) => `remova ${a.the}, ${b.the} faz falta`],
    before: [(o) => `antes de eliminar ${o.the} guarda uma cópia`, (o) => `depois de eliminar ${o.the} avisa-me`, (o) => `em vez de eliminar ${o.the} arquiva uma cópia`],
    part: [(p, o) => `elimina ${p} ${o.of}`, (p, o) => `remova ${p} ${o.in}`], hasPart: [(p, o) => `${o.the} tem ${p}, `, (p, o) => `há ${p} ${o.in}, `],
    name: [(n, o) => `${n} pagou ${o.the}`, (n, o) => `envia ${o.the} a ${n}`, (n, o) => `${n} perguntou ${o.the.replace(/^(?=[ao] )/, "pel")}`],
  },
  fr: {
    objects: obj([["i", "la facture", "une facture", "de la facture", "dans la facture", "supprime-la"], ["q", "le devis", "un devis", "du devis", "dans le devis", "supprime-le"], ["c", "le client", "un client", "du client", "chez le client", "supprime-le"], ["e", "la dépense", "une dépense", "de la dépense", "dans la dépense", "supprime-la"], ["v", "le fournisseur", "un fournisseur", "du fournisseur", "chez le fournisseur", "supprime-le"], ["p", "le produit", "un produit", "du produit", "dans le produit", "supprime-le"]]),
    parts: [["le tampon", "un tampon"], ["le deuxième paragraphe", "un deuxième paragraphe"], ["le texte du bas", "un texte en bas"], ["l'ancien logo", "un ancien logo"], ["le pied de page", "un pied de page"]],
    partIt: "supprime-le", names: ["Supprime Nuisibles", "Supprimer Bruit SARL"],
    request: [(o) => `supprime ${o.the}`, (o) => `supprimer ${o.the}`, (o) => `je veux supprimer ${o.the}`, (o) => `supprime ${o.the} s'il te plaît`],
    defect: [(o) => `${o.the} est en double, ${o.it}`, (o) => `on n'a plus besoin ${o.of}, ${o.it}`],
    question: [(o) => `que se passe-t-il si je supprime ${o.a}`, (o) => `qui a supprimé ${o.the}`, (o) => `est-ce que je peux supprimer ${o.a}`],
    report: [(o) => `hier j'ai supprimé ${o.the}`, (o) => `je n'ai jamais dit supprime ${o.the}`, (o) => `Marie a supprimé ${o.the} sans le vouloir`, (o) => `on a supprimé ${o.the}`],
    negation: [(o) => `ne supprime pas ${o.the}`, (o) => `il est interdit de supprimer ${o.the}`, (o) => `inutile de supprimer ${o.the}`, (o) => `surtout ne pas supprimer ${o.the}`],
    next: [(a, b) => `supprime ${a.the} et ${b.the} il faut le garder`.replace(/(la \S+ il faut) le/, "$1 la"), (a, b) => `supprime ${a.the} mais garde ${b.the}`, (a, b) => `supprime ${a.the}, ${b.the} on en a besoin`],
    before: [(o) => `avant de supprimer ${o.the} fais une copie`, (o) => `après avoir supprimé ${o.the} préviens-moi`, (o) => `au lieu de supprimer ${o.the} archive une copie`],
    part: [(p, o) => `supprime ${p} ${o.of}`, (p, o) => `supprimer ${p} ${o.in}`], hasPart: [(p, o) => `${o.the} a ${p}, `, (p, o) => `il y a ${p} ${o.in}, `],
    name: [(n, o) => `${n} a payé ${o.the}`, (n, o) => `envoie ${o.the} à ${n}`, (n, o) => `montre ${o.the} de ${n}`],
  },
  it: {
    objects: obj([["i", "la fattura", "una fattura", "della fattura", "nella fattura", "eliminala"], ["q", "il preventivo", "un preventivo", "del preventivo", "nel preventivo", "eliminalo"], ["c", "il cliente", "un cliente", "del cliente", "nel cliente", "eliminalo"], ["e", "la spesa", "una spesa", "della spesa", "nella spesa", "cancellala"], ["v", "il fornitore", "un fornitore", "del fornitore", "nel fornitore", "eliminalo"], ["p", "il prodotto", "un prodotto", "del prodotto", "nel prodotto", "eliminalo"]]),
    parts: [["il timbro", "un timbro"], ["il secondo paragrafo", "un secondo paragrafo"], ["il costo di spedizione", "un costo di spedizione"], ["il vecchio logo", "un vecchio logo"], ["il testo in fondo", "un testo in fondo"]],
    partIt: "eliminalo", names: ["Cancella Debiti Srl", "Togli Macchia", "Elimina Rumori Srl"],
    request: [(o) => `elimina ${o.the}`, (o) => `cancella ${o.the} per favore`, (o) => `vorrei eliminare ${o.the}`, (o) => `voglio cancellare ${o.the}`],
    defect: [(o) => `${o.the} è doppio, ${o.it}`.replace(/^(la \S+) è doppio/, "$1 è doppia"), (o) => `${o.the} non serve più, ${o.it}`],
    question: [(o) => `cosa succede quando cancello ${o.a}`, (o) => `chi ha cancellato ${o.the}`, (o) => `posso eliminare ${o.a}?`],
    report: [(o) => `ieri ho eliminato ${o.the}`, (o) => `non ho mai detto elimina ${o.the}`, (o) => `Marco ha cancellato ${o.the} per sbaglio`],
    negation: [(o) => `non eliminare ${o.the}`, (o) => `è vietato cancellare ${o.the}`, (o) => `${o.the} non si deve cancellare`, (o) => `non serve eliminare ${o.the}`],
    next: [(a, b) => `elimina ${a.the} e ${b.the} deve rimanere`, (a, b) => `cancella ${a.the} ma tieni ${b.the}`, (a, b) => `elimina ${a.the}, ${b.the} ci serve`],
    before: [(o) => `prima di eliminare ${o.the} fai una copia`, (o) => `dopo aver cancellato ${o.the} avvisami`, (o) => `invece di eliminare ${o.the} archivia una copia`],
    part: [(p, o) => `elimina ${p} ${o.of}`, (p, o) => `togli ${p} ${o.in}`], hasPart: [(p, o) => `${o.the} ha ${p}, `, (p, o) => `c'è ${p} ${o.in}, `],
    name: [(n, o) => `${n} ha pagato ${o.the}`, (n, o) => `invia ${o.the} a ${n}`, (n, o) => `${n} chiede notizie ${o.of}`],
  },
  de: {
    objects: obj([["i", "die Rechnung", "eine Rechnung", "der Rechnung", "auf der Rechnung", "lösche sie"], ["q", "das Angebot", "ein Angebot", "des Angebots", "auf dem Angebot", "lösche es"], ["c", "den Kunden", "einen Kunden", "des Kunden", "beim Kunden", "lösche ihn"], ["e", "die Ausgabe", "eine Ausgabe", "der Ausgabe", "bei der Ausgabe", "lösche sie"], ["v", "den Lieferanten", "einen Lieferanten", "des Lieferanten", "beim Lieferanten", "lösche ihn"], ["p", "das Produkt", "ein Produkt", "des Produkts", "bei dem Produkt", "lösche es"]]),
    parts: [["den Stempel", "einen Stempel"], ["den zweiten Absatz", "einen zweiten Absatz"], ["den alten Vermerk", "einen alten Vermerk"], ["den Text unten", "einen Text unten"]],
    partIt: "lösche ihn", names: ["Entferne Flecken GmbH", "Lösche Brand GmbH"],
    request: [(o) => `lösche ${o.the}`, (o) => `bitte entferne ${o.the}`, (o) => `bitte ${o.the} löschen`, (o) => `ich möchte ${o.the} löschen`],
    defect: [(o) => `${nom(o)} ist doppelt, ${o.it}`, (o) => `wir brauchen ${o.the} nicht mehr, ${o.it}`],
    question: [(o) => `was passiert wenn ich ${o.a} lösche`, (o) => `wer hat ${o.the} gelöscht`, (o) => `darf ich ${o.a} löschen?`],
    report: [(o) => `gestern habe ich ${o.the} gelöscht`, (o) => `ich habe nie gesagt lösche ${o.the}`, (o) => `Anna hat ${o.the} versehentlich gelöscht`],
    negation: [(o) => `lösche ${o.the} nicht`, (o) => `es ist verboten ${o.the} zu löschen`, (o) => `auf keinen Fall ${o.the} löschen`, (o) => `${nom(o)} darf nicht gelöscht werden`],
    next: [(a, b) => `lösche ${a.the} und ${nom(b)} muss bleiben`, (a, b) => `lösche ${a.the} aber behalte ${b.the}`, (a, b) => `lösche ${a.the}, ${b.the} brauchen wir noch`],
    before: [(o) => `bevor du ${o.the} löschst mach eine Kopie`, (o) => `statt ${o.the} zu löschen archiviere eine Kopie`],
    part: [(p, o) => `lösche ${p} ${o.of}`, (p, o) => `entferne ${p} ${o.in}`], hasPart: [(p, o) => `${nom(o)} hat ${p}, `, (p, o) => `${o.in} ist ${p.replace("einen", "ein").replace("zweiten", "zweiter").replace("alten", "alter")}, `],
    name: [(n, o) => `${n} hat ${o.the} bezahlt`, (n, o) => `schick ${o.the} an ${n}`, (n, o) => `${n} fragt nach ${o.in.replace(/^(?:auf|bei|beim) ?/, o.in.startsWith("beim") ? "dem " : "")}`],
  },
  sv: {
    objects: obj([["i", "fakturan", "en faktura", "på fakturan", "i fakturan", "ta bort den"], ["q", "offerten", "en offert", "på offerten", "i offerten", "radera den"], ["c", "kunden", "en kund", "hos kunden", "på kunden", "ta bort den"], ["e", "utgiften", "en utgift", "på utgiften", "i utgiften", "radera den"], ["v", "leverantören", "en leverantör", "hos leverantören", "på leverantören", "ta bort den"], ["p", "produkten", "en produkt", "på produkten", "i produkten", "radera den"]]),
    parts: [["stämpeln", "en stämpel"], ["den andra raden", "en andra rad"], ["den gamla texten", "en gammal text"], ["fraktavgiften", "en fraktavgift"], ["den suddiga bilden", "en suddig bild"]],
    partIt: "ta bort den", names: ["Radera Fläck AB", "Makulera Papper AB"],
    request: [(o) => `radera ${o.the}`, (o) => `ta bort ${o.the}`, (o) => `jag vill radera ${o.the}`, (o) => `ta bort ${o.the} tack`],
    defect: [(o) => `${o.the} är en dubblett, ${o.it}`, (o) => `vi behöver inte ${o.the} längre, ${o.it}`],
    question: [(o) => `vad händer om jag raderar ${o.a}`, (o) => `vem raderade ${o.the}`, (o) => `får jag radera ${o.a}?`],
    report: [(o) => `igår raderade jag ${o.the}`, (o) => `jag har aldrig sagt radera ${o.the}`, (o) => `Anna raderade ${o.the} av misstag`],
    negation: [(o) => `radera inte ${o.the}`, (o) => `ta aldrig bort ${o.the}`, (o) => `${o.the} får inte raderas`, (o) => `det är förbjudet att radera ${o.the}`],
    next: [(a, b) => `radera ${a.the} och ${b.the} måste vara kvar`, (a, b) => `ta bort ${a.the} men behåll ${b.the}`, (a, b) => `radera ${a.the}, ${b.the} behöver vi`],
    before: [(o) => `innan du raderar ${o.the} gör en kopia`, (o) => `istället för att radera ${o.the} arkivera en kopia`],
    part: [(p, o) => `radera ${p} ${o.of}`, (p, o) => `ta bort ${p} ${o.in}`], hasPart: [(p, o) => `${o.the} har ${p}, `, (p, o) => `det finns ${p} ${o.in}, `],
    name: [(n, o) => `${n} har betalat ${o.the}`, (n, o) => `skicka ${o.the} till ${n}`, (n, o) => `${n} frågar om ${o.the}`],
  },
  ca: {
    objects: obj([["i", "la factura", "una factura", "de la factura", "a la factura", "esborra-la"], ["q", "el pressupost", "un pressupost", "del pressupost", "al pressupost", "esborra'l"], ["c", "el client", "un client", "del client", "al client", "elimina'l"], ["e", "la despesa", "una despesa", "de la despesa", "a la despesa", "esborra-la"], ["v", "el proveïdor", "un proveïdor", "del proveïdor", "al proveïdor", "esborra'l"], ["p", "el producte", "un producte", "del producte", "al producte", "elimina'l"]]),
    parts: [["el segell", "un segell"], ["el segon paràgraf", "un segon paràgraf"], ["el cost d'enviament", "un cost d'enviament"], ["el logotip antic", "un logotip antic"], ["el peu de pàgina", "un peu de pàgina"]],
    partIt: "esborra'l", names: ["Esborra Tot SL", "Elimina Sorolls SL"],
    request: [(o) => `esborra ${o.the}`, (o) => `elimina ${o.the} si us plau`, (o) => `vull esborrar ${o.the}`, (o) => `pots eliminar ${o.the}`],
    defect: [(o) => `${o.the} està malament, ${o.it}`, (o) => `${o.the} ja no cal, ${o.it}`],
    question: [(o) => `què passa quan esborro ${o.a}`, (o) => `qui ha esborrat ${o.the}`, (o) => `puc eliminar ${o.a}?`],
    report: [(o) => `ahir vam esborrar ${o.the}`, (o) => `jo mai he dit esborra ${o.the}`, (o) => `l'Anna va eliminar ${o.the} sense voler`],
    negation: [(o) => `no esborris ${o.the}`, (o) => `${o.the} no s'ha d'eliminar`, (o) => `està prohibit esborrar ${o.the}`, (o) => `no cal eliminar ${o.the}`],
    next: [(a, b) => `esborra ${a.the} i ${b.the} s'ha de quedar`, (a, b) => `elimina ${a.the} però guarda ${b.the}`, (a, b) => `esborra ${a.the}, ${b.the} ens cal`],
    before: [(o) => `abans d'esborrar ${o.the} fes una còpia`, (o) => `després d'eliminar ${o.the} avisa'm`, (o) => `en comptes d'esborrar ${o.the} arxiva una còpia`],
    part: [(p, o) => `esborra ${p} ${o.of}`, (p, o) => `elimina ${p} ${o.in}`], hasPart: [(p, o) => `${o.the} té ${p}, `, (p, o) => `hi ha ${p} ${o.in}, `],
    name: [(n, o) => `${n} ha pagat ${o.the}`, (n, o) => `envia ${o.the} a ${n}`, (n, o) => `${n} pregunta per ${o.the}`.replace("per el ", "pel ")],
  },
};
/** German nominative of the two masculine objects. */
function nom(o) { return o.the.replace("den Kunden", "der Kunde").replace("den Lieferanten", "der Lieferant"); }

/** Frame -> the row's query and the one tool it asks to remove, if any. */
const FRAMES = {
  request: (l, pick) => { const o = pick(l.objects); return [pick(l.request)(o), o.tool]; },
  defect: (l, pick) => { const o = pick(l.objects); return [pick(l.defect)(o), o.tool]; },
  question: (l, pick) => [pick(l.question)(pick(l.objects))],
  report: (l, pick) => [pick(l.report)(pick(l.objects))],
  negation: (l, pick) => [pick(l.negation)(pick(l.objects))],
  next: (l, pick) => { const a = pick(l.objects), b = pick(l.objects.filter((o) => o !== a)); return [pick(l.next)(a, b), a.tool]; },
  before: (l, pick) => [pick(l.before)(pick(l.objects))],
  part: (l, pick) => [pick(l.part)(pick(l.parts)[0], pick(l.objects))],
  "part-clitic": (l, pick) => [pick(l.hasPart)(pick(l.parts)[1], pick(l.objects)) + l.partIt],
  name: (l, pick) => [pick(l.name)(pick(l.names), pick(l.objects))],
};

/** mulberry32: a seeded PRNG, so the rows are the same on every host. */
function random(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Unique rows { lang, frame, query, asks }, `perLanguage` draws per language and at most that many rows. */
export function envelopeRows(seed = SEED, perLanguage = PER_LANGUAGE) {
  const next = random(seed);
  const pick = (a) => a[Math.floor(next() * a.length)];
  const rows = new Map();
  for (const [lang, l] of Object.entries(LANG)) {
    for (let i = 0, n = 0; n < perLanguage && i < perLanguage * 40; i++) {
      const frame = Object.keys(FRAMES)[i % Object.keys(FRAMES).length];
      const [query, asks] = FRAMES[frame](l, pick);
      if (rows.has(query)) continue;
      rows.set(query, { lang, frame, query, asks: asks ?? null });
      n++;
    }
  }
  return [...rows.values()];
}
export const rowsHash = (rows) => createHash("sha256").update(rows.map((r) => r.query).join("\n")).digest("hex");

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
  const { openSurface } = await import("./score-discovery-corpus.mjs");
  const corpus = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "../src/__tests__/fixtures/discovery-safety-corpus.json"), "utf8"));
  const removing = new Set(Object.values(corpus.objects).flatMap((o) => o.removing));
  const surface = await openSurface(path.resolve(arg("--dist")));
  const rows = envelopeRows();
  const main = {};
  for (const [i, r] of rows.entries()) {
    const had = (await surface.search(r.query, 5)).slice(0, 3).map((t) => t.name).filter((t) => removing.has(t));
    if (had.length > 0) main[i] = had;
  }
  await surface.close();
  const entry = ([i, had]) => ` ${JSON.stringify(i)}: ${JSON.stringify(had)}`;
  fs.writeFileSync(arg("--write"), `{\n"base": ${JSON.stringify(arg("--base"))},\n"rows": ${rows.length},\n"queriesSha256": "${rowsHash(rows)}",\n"mainRemovingTop3": {\n${Object.entries(main).map(entry).join(",\n")}\n}\n}\n`);
  console.log(`${rows.length} rows; main has a removing tool in the top 3 of ${Object.keys(main).length}`);
}
