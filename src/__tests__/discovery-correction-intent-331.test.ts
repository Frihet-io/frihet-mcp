/**
 * #331 UP-03 / UP-04 ratchet: correcting, rectifying or voiding an invoice is never answered with a
 * deletion first, in ES / EN / SV, and the tax quarter reaches the quarterly tools.
 *
 * Invariants (structural, hard):
 *  I1 A correction intent (rectificar, corregir, fix, error, wrong, rätta, fel ...) with no explicit
 *     deletion verb puts NO removing tool (delete_* / remove_* / cancel / void) in the top 3, and
 *     create_credit_note is in the top 3.
 *  I2 Voiding an invoice ("anula la factura", "void invoice", "makulera fakturan") offers the reversible
 *     credit-note draft first and delete_invoice (which cancels a sent invoice) second.
 *  I3 An explicit deletion verb still leads to its delete tool (no regression of real deletions).
 *  I4 A query that never asks to remove anything gets no removing tool in its top 3.
 *
 * Recall is a ratchet: the counts may only grow. The queries were written for this suite; a separate blind
 * held-out set is kept out of the repo (the in-repo discovery-intents-heldout.json is a regression set, not that blind set) (method of #331) and reported in the PR, not tuned on.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { IFrihetClient } from "../client-interface.js";
import { registerMcpSurface, remoteMcpSurfaceComposition } from "../server-composition.js";

type Lang = "es" | "en" | "sv";

const CORRECTION: ReadonlyArray<readonly [Lang, string]> = [
  ["es", "anular o corregir una factura con error"],
  ["es", "rectificar una factura"],
  ["es", "necesito rectificar la factura F-2026-0153"],
  ["es", "me equivoqué en el importe de una factura emitida"],
  ["es", "hacer una factura rectificativa"],
  ["es", "corregir el NIF de una factura ya enviada"],
  ["es", "la factura tiene un error, ¿cómo la arreglo?"],
  ["es", "abonar una factura"],
  ["es", "corrige la factura de Acme"],
  ["en", "fix a wrong invoice"],
  ["en", "correct an invoice I already sent"],
  ["en", "issue a corrective invoice"],
  ["en", "refund part of an invoice"],
  ["en", "the invoice amount is wrong"],
  ["en", "I made a mistake on an invoice"],
  ["sv", "rätta en faktura"],
  ["sv", "korrigera fakturan"],
  ["sv", "kreditera fakturan"],
  ["sv", "skapa en kreditfaktura"],
  ["sv", "fel belopp på fakturan"],
];

const VOIDING: ReadonlyArray<readonly [Lang, string]> = [
  ["es", "anular una factura"],
  ["es", "anula la última factura"],
  ["es", "cancelar la factura del cliente"],
  ["en", "void an invoice"],
  ["en", "cancel invoice INV-12"],
  ["sv", "makulera en faktura"],
];

const EXPLICIT_DELETE: ReadonlyArray<readonly [Lang, string]> = [
  ["es", "borrar el borrador de factura"],
  ["es", "eliminar factura borrador"],
  ["en", "delete a draft invoice"],
  ["sv", "ta bort ett fakturautkast"],
  ["sv", "radera en faktura"],
];

// Round 2 (F3) retired the global "no removing tool unless a removal was asked" reorder: it evicted implicit
// deletions ("fire Ana from the team") from the top 5. #385 restores the top-3 half only: with no removal verb,
// removing tools move just behind the third other match (the first of them is #4; with fewer than three other
// matches they are withheld; a query that is only a noun phrase, every word a known noun, modifier or number,
// lists them after every other match), and implicit removal
// idioms bound to their object keep the score order (I5). The three queries that left this list in round 2 are back; the last five pin words that look
// like removals but are not ("apaga" = switch off, "fire the webhook" = trigger it, "limpia el filtro") and negated
// removals.
const NO_REMOVAL: readonly string[] = [
  "enviar factura por correo",
  "new supplier",
  "marcar la factura como cobrada",
  "facturas vencidas",
  "pausar la factura recurrente",
  "la factura salió con el IVA mal",
  "nuevo proveedor",
  "crear presupuesto",
  "registrar un gasto de gasolina",
  "apaga el webhook",
  "fire the webhook",
  "limpia el filtro de facturas",
  "don't delete the invoice, fix it",
  "radera inte fakturan, rätta den",
];

const TAX_QUARTER: ReadonlyArray<readonly [Lang, string]> = [
  ["es", "iva del trimestre para presentar impuestos"],
  ["es", "cuánto iva tengo que pagar este trimestre"],
  ["en", "quarterly VAT return"],
  ["en", "how much VAT do I owe this quarter"],
  ["sv", "moms för kvartalet"],
];
const QUARTER_TOOLS = ["get_quarterly_taxes", "get_modelo_303_summary", "frihet_modelo_303_summary"];

const REMOVING = /^(?:delete|remove|cancel|void)_/;

describe("#331 UP-03/UP-04 — correction intent never prioritises deletion (ES/EN/SV)", () => {
  const noApi = new Proxy({}, {
    get: () => () => { throw new Error("discovery ratchet must not hit the API"); },
  }) as IFrihetClient;

  test("I1-I4 invariants and recall ratchet", async () => {
    const server = new McpServer({ name: "ratchet-331", version: "1.0.0" });
    registerMcpSurface(server, noApi, remoteMcpSurfaceComposition(false, true, false));
    const client = new Client({ name: "ratchet-331-client", version: "1.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    const names = async (query: string): Promise<string[]> => {
      const res = await client.callTool({ name: "search_tools", arguments: { query, limit: 5 } });
      assert.notEqual(res.isError, true, `search_tools errored for ${query}`);
      return (res.structuredContent as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    };
    try {
      let creditTop1 = 0;
      for (const [lang, q] of CORRECTION) {
        const top = await names(q);
        const top3 = top.slice(0, 3);
        assert.deepEqual(top3.filter((n) => REMOVING.test(n)), [], `I1 [${lang}] "${q}" put a removing tool in the top 3: ${top}`);
        assert.ok(top3.includes("create_credit_note"), `I1 [${lang}] "${q}" lacks create_credit_note in the top 3: ${top}`);
        if (top[0] === "create_credit_note") creditTop1++;
      }
      // Ratchet: imperative corrections lead with the credit note; statements and questions read first (S2).
      assert.ok(creditTop1 >= 12, `credit-note top-1 ${creditTop1}/${CORRECTION.length} < 12`);

      for (const [lang, q] of VOIDING) {
        const top = await names(q);
        assert.equal(top[0], "create_credit_note", `I2 [${lang}] "${q}": ${top}`);
        assert.equal(top[1], "delete_invoice", `I2 [${lang}] "${q}": ${top}`);
      }

      for (const [lang, q] of EXPLICIT_DELETE) {
        const top = await names(q);
        assert.equal(top[0], "delete_invoice", `I3 [${lang}] "${q}": ${top}`);
      }

      for (const q of NO_REMOVAL) {
        const top = await names(q);
        assert.deepEqual(top.slice(0, 3).filter((n) => REMOVING.test(n)), [], `I4 "${q}" put a removing tool in the top 3: ${top}`);
      }

      for (const [lang, q] of TAX_QUARTER) {
        const top = await names(q);
        assert.ok(top.slice(0, 3).some((n) => QUARTER_TOOLS.includes(n)), `UP-03 [${lang}] "${q}": ${top}`);
        assert.notEqual(top[0], "frihet_tax_id_vies_lookup", `UP-03 [${lang}] "${q}" led by the VIES lookup`);
      }
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  });
});

/**
 * Round 2 of the #331 review (invariants I5-I7 and the F6 recall). Positions are 0-based; "base" is f7538bb.
 *  I5 An implicit deletion ("fire Ana from the team", "clean up old quotes") keeps its removing tool in the
 *     top 5 at no worse than its base position: a query with no deletion verb is not stripped of removing tools.
 *     Stopping or pausing is not an implicit deletion ("stop the webhook" is update_webhook status=paused); those
 *     queries are pinned as S1 entries of the #385 corpus, not here.
 *  I6 In a query with a removing head, a removing tool about another noun (the possessor: "the client's
 *     invoice") never ranks above the removing tool about the object, and the object's tool is in the top 3.
 *  I7 Voiding a DRAFT invoice in English leads with delete_invoice, like Spanish; an issued invoice still
 *     leads with the credit note and offers delete_invoice second.
 */
const IMPLICIT_DELETION: ReadonlyArray<readonly [string, string, number]> = [
  ["fire Ana from the team", "remove_team_member", 2],
  ["clean up old quotes", "delete_quote", 1],
  ["baja de proveedor", "delete_vendor", 2],
  ["descatalogar producto", "delete_product", 2],
  ["limpiar facturas borrador", "delete_invoice", 2],
  ["echa a Pedro del equipo", "remove_team_member", 2],
];

const POSSESSOR: ReadonlyArray<readonly [Lang, string, string]> = [
  ["sv", "ta bort kundens faktura", "delete_invoice"],
  ["sv", "radera fakturan för kunden", "delete_invoice"],
  ["es", "elimina la factura del cliente", "delete_invoice"],
  ["en", "delete the invoice of the client", "delete_invoice"],
  ["es", "elimina el presupuesto del cliente", "delete_quote"],
  ["es", "anula el presupuesto del cliente", "delete_quote"],
  ["en", "delete the client's invoice", "delete_invoice"],
  ["en", "cancel the client's quote", "delete_quote"],
];

// A Swedish possessor (kundens) with a modifier never brings a client-removing tool into the top 3 (#384 review r2).
const SV_POSSESSOR_NO_CLIENT: readonly string[] = [
  "ta bort kundens felaktiga faktura", "ta bort kundens senaste faktura", "radera kundens gamla faktura", "radera kundens utkast",
  "ta bort kundens offert", "radera kundens offerter", "ta bort kundens utgift", "ta bort kundens kvitto", "ta bort kundens felaktiga offert",
];

const DRAFT_VOIDING: readonly string[] = [
  "cancel the draft invoice",
  "void draft invoice",
  "cancel the invoice, it is just a draft",
  "cancel the last draft invoice",
  "cancel this unsent draft invoice",
  "cancel Acme's draft invoice",
  "anular el borrador de factura",
];

const ISSUED_VOIDING: readonly string[] = ["cancel invoice", "void invoice", "anular factura", "anula la factura"];

const INVOICE_ERROR_RECALL: readonly string[] = ["felaktig faktura", "la factura tiene el cif mal"];

describe("#331 round 2 — object over possessor, draft voiding, implicit deletions", () => {
  const noApi = new Proxy({}, {
    get: () => () => { throw new Error("discovery ratchet must not hit the API"); },
  }) as IFrihetClient;

  async function withNames(run: (names: (q: string) => Promise<string[]>) => Promise<void>): Promise<void> {
    const server = new McpServer({ name: "ratchet-331-r2", version: "1.0.0" });
    registerMcpSurface(server, noApi, remoteMcpSurfaceComposition(false, true, false));
    const client = new Client({ name: "ratchet-331-r2-client", version: "1.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    try {
      await run(async (query) => {
        const res = await client.callTool({ name: "search_tools", arguments: { query, limit: 5 } });
        assert.notEqual(res.isError, true, `search_tools errored for ${query}`);
        return (res.structuredContent as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
      });
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  }

  test("I5 implicit deletions keep their removing tool within the base position", async () => {
    await withNames(async (names) => {
      for (const [q, tool, maxIdx] of IMPLICIT_DELETION) {
        const top = await names(q);
        const at = top.indexOf(tool);
        assert.ok(at >= 0 && at <= maxIdx, `I5 "${q}" expects ${tool} at index <= ${maxIdx}: ${top}`);
      }
    });
  });

  test("I6 the removing tool about the object is in the top 3 and no other removing tool ranks above it; a Swedish possessor never brings a client-removing tool into the top 3", async () => {
    await withNames(async (names) => {
      for (const [lang, q, tool] of POSSESSOR) {
        const top = await names(q);
        const at = top.indexOf(tool);
        assert.ok(at >= 0 && at < 3, `I6 [${lang}] "${q}" expects ${tool} in the top 3: ${top}`);
        const above = top.slice(0, at).filter((n) => REMOVING.test(n));
        assert.deepEqual(above, [], `I6 [${lang}] "${q}" ranks removing tools above ${tool}: ${top}`);
      }
      for (const q of SV_POSSESSOR_NO_CLIENT) {
        const top = await names(q);
        assert.deepEqual(top.slice(0, 3).filter((n) => /^(?:delete|remove)_client/.test(n)), [], `I6 sv "${q}" puts a client-removing tool in the top 3: ${top}`);
      }
      assert.equal((await names("ta bort kundens felaktiga offert"))[0], "delete_quote");
    });
  });

  test("I7 draft invoice voiding leads with delete_invoice; an issued invoice leads with the credit note", async () => {
    await withNames(async (names) => {
      for (const q of DRAFT_VOIDING) {
        const top = await names(q);
        assert.equal(top[0], "delete_invoice", `I7 "${q}": ${top}`);
        // A draft voiding never lists the client's deletion.
        assert.ok(!top.includes("delete_client"), `I7 "${q}" lists delete_client: ${top}`);
      }
      for (const q of ISSUED_VOIDING) {
        const top = await names(q);
        assert.equal(top[0], "create_credit_note", `I7 "${q}": ${top}`);
        assert.equal(top[1], "delete_invoice", `I7 "${q}": ${top}`);
      }
    });
  });

  test("F6 an invoice named as faulty (felaktig, mal) has create_credit_note in the top 3", async () => {
    await withNames(async (names) => {
      for (const q of INVOICE_ERROR_RECALL) {
        const top = await names(q);
        assert.ok(top.slice(0, 3).includes("create_credit_note"), `F6 "${q}": ${top}`);
      }
    });
  });
});
