/**
 * FRI-275 — Frihet Care read-only contextual diagnostic contract.
 *
 * A REAL FrihetClient talks to a local node:http server acting as the ERP API, so
 * proofs (a) and (c) are taken on the wire, not on a mock's honour:
 *   (a) only GET requests, and every client method used backs a readOnlyHint tool;
 *   (b) private/internal notes injected into fixtures never reach the output;
 *   (c) URL allowlist: no admin/support/global endpoint, no other company's data;
 *   (d) every stop condition stops, and nothing is read after the stop;
 *   (e) an unobservable cause is `unknown` with a human route, never a guess.
 * Fixtures are synthetic.
 */

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { FrihetClient } from "../client.js";
import type { IFrihetClient } from "../client-interface.js";
import { sanitizeClaudeOutput } from "../claude-output-privacy.js";
import { registerAllTools } from "../tools/register-all.js";
import {
  CARE_DIAGNOSTIC_READS,
  runCareDiagnostic,
  type CareCaseKind,
  type CareConsent,
  type CareDiagnosis,
  type CareReadClient,
} from "../care-diagnostic.js";

const COMPANY = "company_synthetic_a";
const OTHER_COMPANY = "company_synthetic_b";
const DOC = "inv_synthetic_001";
const PRIVATE = "PRIVATE-NOTE-7f3a"; // marker injected into every free-text field of the fixtures

// ---------------------------------------------------------------- fixtures (synthetic)

const privateFields = {
  notes: `${PRIVATE} customer said`,
  internalNotes: `${PRIVATE} internal`,
  privateNotes: `${PRIVATE} private`,
  clientName: `${PRIVATE} Cliente Ficticio SL`,
  clientTaxId: "B00000000",
};

const NATURE_OK = {
  documentNature: "complete",
  documentNumberFinal: true,
  documentNumber: "F-2026-0001",
  documentNatureFinal: { version: 1, nature: "complete", authority: "numbering-v1", documentNumber: "F-2026-0001" },
};

const issuedOriginal = (over: Record<string, unknown> = {}) => ({ id: DOC, status: "sent", total: 121, ...privateFields, ...NATURE_OK, ...over });
const imported = (over: Record<string, unknown> = {}) => ({
  id: DOC,
  status: "paid",
  total: 121,
  amountPaid: 121,
  outstandingAmount: 0,
  source: "historical_import",
  sourceSystem: "holded",
  importedAt: "2026-01-15T10:00:00.000Z",
  documentNumberFinal: true,
  ...privateFields,
  ...over,
});

const CORRECTION_SERIES = { id: "s_rect", name: `${PRIVATE} serie`, pattern: "R-{YYYY}-{N}", prefix: "R", purpose: "rectificativa", documentFamily: "complete" };
const ORDINARY_SERIES = { id: "s_main", name: "Principal", pattern: "F-{YYYY}-{N}", prefix: "F", purpose: "invoice", documentFamily: "complete" };

// ---------------------------------------------------------------- fake ERP backend

interface Hit {
  method: string;
  url: string;
}

type Responder = (hit: Hit) => { status: number; body: unknown };

let server: Server;
let baseUrl = "";
let hits: Hit[] = [];
let responder: Responder = () => ({ status: 500, body: {} });

before(async () => {
  server = createServer((req, res) => {
    const hit = { method: req.method ?? "", url: req.url ?? "" };
    hits.push(hit);
    const { status, body } = responder(hit);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

function backend(invoice: unknown, series: unknown[] = [ORDINARY_SERIES, CORRECTION_SERIES]): Responder {
  return ({ url }) => {
    if (url === `/invoices/${DOC}`) return { status: 200, body: { data: invoice } };
    if (url === "/series") return { status: 200, body: { data: series } };
    return { status: 599, body: { error: "unexpected_route" } };
  };
}

interface Live {
  company: string | undefined;
  consent: CareConsent | undefined;
}

function liveState(kind: CareCaseKind, documentId = DOC): Live {
  return { company: COMPANY, consent: { companyId: COMPANY, caseRef: { kind, documentId }, status: "granted" } };
}

async function run(kind: CareCaseKind, respond: Responder, state: Live = liveState(kind), documentId = DOC): Promise<CareDiagnosis> {
  hits = [];
  responder = respond;
  const client = new FrihetClient("synthetic-test-key", baseUrl);
  return runCareDiagnostic(client, {
    sessionCompanyId: () => state.company,
    consent: () => state.consent,
    caseRef: { kind, documentId },
  });
}

const ALLOWED_PATHS = [new RegExp(`^/invoices/${DOC}$`, "u"), /^\/series$/u];

function assertReadOnlyAllowlisted(): void {
  for (const hit of hits) {
    assert.equal(hit.method, "GET", `non-GET call ${hit.method} ${hit.url}`);
    assert.ok(ALLOWED_PATHS.some((re) => re.test(hit.url)), `URL outside allowlist: ${hit.url}`);
  }
}

// ---------------------------------------------------------------- case matrix

interface MatrixRow {
  name: string;
  kind: CareCaseKind;
  invoice: unknown;
  series?: unknown[];
  expect: [status: string, code: string, availableVersion: string, step: string, route: string];
  reads: number;
}

const MATRIX: MatrixRow[] = [
  // Case 1 — class of ERP #4534: a normal account cannot issue a corrective invoice.
  { name: "C1 original is a draft", kind: "invoice_correction_blocked", invoice: issuedOriginal({ status: "draft" }), expect: ["verified", "original_not_eligible", "current", "review_original_invoice", "frihet_support"], reads: 1 },
  { name: "C1 original is itself a correction", kind: "invoice_correction_blocked", invoice: issuedOriginal({ rectificativa: { tipo: "I" } }), expect: ["verified", "original_not_eligible", "current", "review_original_invoice", "frihet_support"], reads: 1 },
  { name: "C1 complete-invoice checkbox was unchecked at issuance", kind: "invoice_correction_blocked", invoice: issuedOriginal({ documentNature: undefined, documentNatureFinal: undefined }), expect: ["verified", "complete_invoice_declaration_missing", "unknown", "request_fiscal_review_keep_draft", "frihet_support"], reads: 1 },
  { name: "C1 nature proof bound to another number", kind: "invoice_correction_blocked", invoice: issuedOriginal({ documentNatureFinal: { ...NATURE_OK.documentNatureFinal, documentNumber: "F-OTHER" } }), expect: ["verified", "complete_invoice_declaration_missing", "unknown", "request_fiscal_review_keep_draft", "frihet_support"], reads: 1 },
  { name: "C1 no correction series for complete invoices", kind: "invoice_correction_blocked", invoice: issuedOriginal(), series: [ORDINARY_SERIES, { ...CORRECTION_SERIES, documentFamily: "simplified" }], expect: ["verified", "correction_series_missing", "current", "configure_correction_series", "workspace_admin"], reads: 2 },
  { name: "C1 all observable OK → activation not observable", kind: "invoice_correction_blocked", invoice: issuedOriginal(), expect: ["unknown", "activation_not_observable", "unknown", "keep_draft_contact_support", "frihet_support"], reads: 2 },
  { name: "C1 invoice without status", kind: "invoice_correction_blocked", invoice: issuedOriginal({ status: undefined }), expect: ["unknown", "not_evaluable", "unknown", "keep_draft_contact_support", "frihet_support"], reads: 1 },
  // Case 2 — class of ERP #2318: migrated history (source identity, statuses, balances, safe retries).
  { name: "C2 imported without source identity", kind: "imported_invoice_history", invoice: imported({ source: undefined, sourceSystem: undefined, documentNumberFinal: undefined }), expect: ["verified", "import_source_identity_missing", "unknown", "keep_record_do_not_reimport", "frihet_support"], reads: 1 },
  { name: "C2 unknown source system", kind: "imported_invoice_history", invoice: imported({ sourceSystem: "spreadsheet-x" }), expect: ["verified", "import_source_system_unknown", "unknown", "keep_record_do_not_reimport", "frihet_support"], reads: 1 },
  { name: "C2 status outside Frihet statuses", kind: "imported_invoice_history", invoice: imported({ status: "cobrada" }), expect: ["verified", "import_status_invalid", "unknown", "keep_record_do_not_reimport", "frihet_support"], reads: 1 },
  { name: "C2 paid with amount unrecorded", kind: "imported_invoice_history", invoice: imported({ amountPaid: undefined, outstandingAmount: undefined }), expect: ["verified", "import_balance_inconsistent", "unknown", "keep_record_do_not_reimport", "frihet_support"], reads: 1 },
  { name: "C2 overpaid", kind: "imported_invoice_history", invoice: imported({ amountPaid: 200, outstandingAmount: 0 }), expect: ["verified", "import_balance_inconsistent", "unknown", "keep_record_do_not_reimport", "frihet_support"], reads: 1 },
  { name: "C2 sent but fully paid", kind: "imported_invoice_history", invoice: imported({ status: "sent", amountPaid: 121, outstandingAmount: 0 }), expect: ["verified", "import_balance_inconsistent", "unknown", "keep_record_do_not_reimport", "frihet_support"], reads: 1 },
  { name: "C2 outstanding cache disagrees", kind: "imported_invoice_history", invoice: imported({ status: "sent", amountPaid: 21, outstandingAmount: 50 }), expect: ["verified", "import_balance_inconsistent", "unknown", "keep_record_do_not_reimport", "frihet_support"], reads: 1 },
  { name: "C2 negative paid basis", kind: "imported_invoice_history", invoice: imported({ status: "sent", amountPaid: -5, outstandingAmount: undefined }), expect: ["verified", "import_balance_inconsistent", "unknown", "keep_record_do_not_reimport", "frihet_support"], reads: 1 },
  { name: "C2 consistent partial", kind: "imported_invoice_history", invoice: imported({ status: "partial", amountPaid: 21, outstandingAmount: 100 }), expect: ["unknown", "no_import_finding", "unknown", "general_help", "frihet_support"], reads: 1 },
  { name: "C2 total missing → not evaluable", kind: "imported_invoice_history", invoice: imported({ total: undefined }), expect: ["unknown", "not_evaluable", "unknown", "keep_record_do_not_reimport", "frihet_support"], reads: 1 },
  { name: "C2 imported credit note (negative total) is not a receivable", kind: "imported_invoice_history", invoice: imported({ total: -121, amountPaid: undefined, outstandingAmount: undefined }), expect: ["unknown", "no_import_finding", "unknown", "general_help", "frihet_support"], reads: 1 },
  { name: "C2 substitution correction (tipo S) is not a receivable", kind: "imported_invoice_history", invoice: imported({ rectificativa: { tipo: "S" }, amountPaid: undefined, outstandingAmount: undefined }), expect: ["unknown", "no_import_finding", "unknown", "general_help", "frihet_support"], reads: 1 },
  { name: "C2 payment authority V1 record → not evaluable", kind: "imported_invoice_history", invoice: imported({ paymentAuthorityVersion: 1, amountPaid: undefined }), expect: ["unknown", "not_evaluable", "unknown", "keep_record_do_not_reimport", "frihet_support"], reads: 1 },
  { name: "C2 deposit settlements → not evaluable", kind: "imported_invoice_history", invoice: imported({ depositSettlements: [{ amount: 21 }], amountPaid: 100 }), expect: ["unknown", "not_evaluable", "unknown", "keep_record_do_not_reimport", "frihet_support"], reads: 1 },
  { name: "C2 not an imported record", kind: "imported_invoice_history", invoice: issuedOriginal(), expect: ["unknown", "no_import_finding", "unknown", "general_help", "frihet_support"], reads: 1 },
];

describe("care diagnostic — case matrix", () => {
  for (const row of MATRIX) {
    test(row.name, async () => {
      const out = await run(row.kind, backend(row.invoice, row.series));
      const [status, code, availableVersion, step, route] = row.expect;
      assert.deepEqual(
        [out.cause.status, out.cause.code, out.availableVersion, out.nextSafeStep.code, out.humanRoute.code],
        [status, code, availableVersion, step, route],
      );
      assert.equal(out.stopped, undefined);
      assert.equal(hits.length, row.reads);
      assertReadOnlyAllowlisted();
      // (b) private notes never reach the output, and the output is already Claude-privacy clean.
      const text = JSON.stringify(out);
      assert.ok(!text.includes(PRIVATE), "private note leaked into the diagnosis");
      assert.ok(!text.includes("B00000000"), "tax id leaked into the diagnosis");
      assert.deepEqual(sanitizeClaudeOutput(out), out);
    });
  }
});

// ---------------------------------------------------------------- (a) read-only proof

describe("care diagnostic — (a) read-only", () => {
  test("every client method it may call backs an MCP tool advertised readOnlyHint: true", () => {
    const annotations: Record<string, { readOnlyHint?: boolean } | undefined> = {};
    const capture = { registerTool: (name: string, config: { annotations?: { readOnlyHint?: boolean } }) => { annotations[name] = config.annotations; } };
    registerAllTools(capture as unknown as McpServer, new Proxy({}, { get: () => () => Promise.resolve({}) }) as IFrihetClient);
    for (const [method, tool] of Object.entries(CARE_DIAGNOSTIC_READS)) {
      assert.ok(tool in annotations, `${method} → ${tool} is not a registered tool`);
      assert.equal(annotations[tool]?.readOnlyHint, true, `${tool} is not readOnlyHint: true`);
    }
  });

  test("across the whole matrix only CARE_DIAGNOSTIC_READS methods are touched", async () => {
    const touched = new Set<string>();
    for (const row of MATRIX) {
      const answers: Record<string, unknown> = {
        getInvoice: row.invoice,
        listSeries: { data: row.series ?? [ORDINARY_SERIES, CORRECTION_SERIES] },
      };
      const spy = new Proxy({}, {
        get: (_t, prop) => {
          if (typeof prop !== "string" || prop === "then") return undefined;
          return () => {
            touched.add(prop);
            return Promise.resolve(answers[prop]);
          };
        },
      }) as CareReadClient;
      const state = liveState(row.kind);
      await runCareDiagnostic(spy, { sessionCompanyId: () => state.company, consent: () => state.consent, caseRef: { kind: row.kind, documentId: DOC } });
    }
    assert.deepEqual([...touched].sort(), Object.keys(CARE_DIAGNOSTIC_READS).sort());
  });
});

// ---------------------------------------------------------------- (c) no admin/global/cross-company read

describe("care diagnostic — (c) URL allowlist and company scope", () => {
  test("requests carry no query string, no admin/support/global path and only the consented document", async () => {
    await run("invoice_correction_blocked", backend(issuedOriginal()));
    assert.deepEqual(hits.map((h) => h.url), [`/invoices/${DOC}`, "/series"]);
    for (const hit of hits) {
      assert.ok(!hit.url.includes("?"), hit.url);
      assert.ok(!/admin|support|global|workspace|company|users|gestoria/iu.test(hit.url), hit.url);
    }
  });

  test("a document id that would escape the path is refused before any read", async () => {
    for (const bad of ["../admin", "a/b", "", "x".repeat(129), "inv%2F..", " inv"]) {
      const out = await run("invoice_correction_blocked", backend(issuedOriginal()), liveState("invoice_correction_blocked", bad), bad);
      assert.equal(out.stopped?.reason, "case_invalid", bad);
      assert.equal(hits.length, 0, bad);
    }
  });

  test("consent for another company never reads", async () => {
    const state = liveState("invoice_correction_blocked");
    state.consent = { ...state.consent!, companyId: OTHER_COMPANY };
    const out = await run("invoice_correction_blocked", backend(issuedOriginal()), state);
    assert.equal(out.stopped?.reason, "company_switched");
    assert.equal(hits.length, 0);
  });
});

// ---------------------------------------------------------------- (d) stop conditions

function assertStopped(out: CareDiagnosis, reason: string): void {
  assert.equal(out.stopped?.reason, reason);
  assert.deepEqual([out.cause.status, out.cause.code, out.availableVersion, out.nextSafeStep.code, out.humanRoute.code], ["unknown", "stopped", "unknown", "general_help", "frihet_support"]);
  assert.ok(out.stopped.es.length > 0 && out.stopped.en.length > 0);
  assert.ok(!JSON.stringify(out).includes(PRIVATE));
}

describe("care diagnostic — (d) stops and reads nothing after", () => {
  test("consent revoked before start → zero reads", async () => {
    const state = liveState("invoice_correction_blocked");
    state.consent = { ...state.consent!, status: "revoked" };
    assertStopped(await run("invoice_correction_blocked", backend(issuedOriginal()), state), "consent_revoked");
    assert.equal(hits.length, 0);
  });

  test("consent withdrawn (undefined) before start → zero reads", async () => {
    const state = liveState("imported_invoice_history");
    state.consent = undefined;
    assertStopped(await run("imported_invoice_history", backend(imported()), state), "consent_revoked");
    assert.equal(hits.length, 0);
  });

  test("consent revoked mid-diagnosis → the next read never happens", async () => {
    const state = liveState("invoice_correction_blocked");
    const base = backend(issuedOriginal());
    const out = await run("invoice_correction_blocked", (hit) => {
      state.consent = { ...state.consent!, status: "revoked" };
      return base(hit);
    }, state);
    assertStopped(out, "consent_revoked");
    assert.deepEqual(hits.map((h) => h.url), [`/invoices/${DOC}`]);
  });

  test("consent revoked during the only read → no answer from that data", async () => {
    const state = liveState("imported_invoice_history");
    const base = backend(imported({ amountPaid: 200 }));
    const out = await run("imported_invoice_history", (hit) => {
      state.consent = undefined;
      return base(hit);
    }, state);
    assertStopped(out, "consent_revoked");
    assert.equal(hits.length, 1);
  });

  test("company switched mid-diagnosis → stop, no further read", async () => {
    const state = liveState("invoice_correction_blocked");
    const base = backend(issuedOriginal());
    const out = await run("invoice_correction_blocked", (hit) => {
      state.company = OTHER_COMPANY;
      return base(hit);
    }, state);
    assertStopped(out, "company_switched");
    assert.equal(hits.length, 1);
  });

  test("consent scoped to another case → stop before reading", async () => {
    const state = liveState("invoice_correction_blocked", "inv_synthetic_other");
    assertStopped(await run("invoice_correction_blocked", backend(issuedOriginal()), state), "consent_out_of_scope");
    assert.equal(hits.length, 0);
    const kindMismatch = liveState("imported_invoice_history");
    assertStopped(await run("invoice_correction_blocked", backend(issuedOriginal()), kindMismatch), "consent_out_of_scope");
    assert.equal(hits.length, 0);
  });

  test("no session company → stop before reading", async () => {
    const state = liveState("invoice_correction_blocked");
    state.company = undefined;
    assertStopped(await run("invoice_correction_blocked", backend(issuedOriginal()), state), "session_expired");
    assert.equal(hits.length, 0);
  });

  test("401 session expired → stop, no further read", async () => {
    assertStopped(await run("invoice_correction_blocked", () => ({ status: 401, body: { error: "unauthorized" } })), "session_expired");
    assert.equal(hits.length, 1);
  });

  for (const status of [404, 405]) {
    test(`${status} backend not deployed → stop, no further read`, async () => {
      const base = backend(issuedOriginal());
      const out = await run("invoice_correction_blocked", (hit) => (hit.url === "/series" ? { status, body: { error: "not_found" } } : base(hit)));
      assertStopped(out, "backend_unavailable");
      assert.deepEqual(hits.map((h) => h.url), [`/invoices/${DOC}`, "/series"]);
    });
  }
});

// ---------------------------------------------------------------- (e) unknown is never a guess

describe("care diagnostic — (e) unknown cause routes to a human", () => {
  test("every unknown outcome in the matrix carries a human route and no 'current' fix claim", async () => {
    for (const row of MATRIX.filter((r) => r.expect[0] === "unknown")) {
      const out = await run(row.kind, backend(row.invoice, row.series));
      assert.equal(out.cause.status, "unknown");
      assert.equal(out.availableVersion, "unknown", row.name);
      assert.ok(out.humanRoute.es && out.humanRoute.en, row.name);
    }
  });

  test("server error → read_failed, unknown, human route, no retry advice for a non-retryable status", async () => {
    const out = await run("imported_invoice_history", () => ({ status: 503, body: { error: "unavailable" } }));
    assert.deepEqual([out.cause.status, out.cause.code, out.nextSafeStep.code, out.humanRoute.code], ["unknown", "read_failed", "general_help", "frihet_support"]);
    assert.equal(out.stopped, undefined);
    assert.equal(hits.length, 1);
  });

  test("a non-API exception is not swallowed into a verified cause", async () => {
    const state = liveState("invoice_correction_blocked");
    const broken = { getInvoice: () => Promise.reject(new TypeError("boom")), listSeries: () => Promise.reject(new TypeError("boom")) } as unknown as CareReadClient;
    const out = await runCareDiagnostic(broken, { sessionCompanyId: () => state.company, consent: () => state.consent, caseRef: { kind: "invoice_correction_blocked", documentId: DOC } });
    assert.deepEqual([out.cause.status, out.cause.code], ["unknown", "read_failed"]);
  });

  test("series payload without a data array → not_evaluable, never 'series missing'", async () => {
    const out = await run("invoice_correction_blocked", ({ url }) => (url === "/series" ? { status: 200, body: { items: [] } } : { status: 200, body: { data: issuedOriginal() } }));
    assert.deepEqual([out.cause.status, out.cause.code], ["unknown", "not_evaluable"]);
  });
});
