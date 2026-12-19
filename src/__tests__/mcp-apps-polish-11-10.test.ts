/**
 * 11/10 Polish verification tests for Frihet MCP Apps:
 * - Strict HTML byte budget (<= 47,500 bytes across all 5 surfaces)
 * - Motion & tactile feedback (`--ease-out`, `:active scale(0.985)`, zero `transition: all`, zero row transition, `prefers-reduced-motion`)
 * - Coarse pointer >= 44px & <= 640px responsive rules
 * - Persistent selection across filters/search/page/`widgetState` (`checkedLabels`, `statusFilter`, `clientFilter`, `#selection-chip`, `#btn-clear-selection`)
 * - Actionable filtered-empty (`#btn-reset-filters`) vs calm workspace-empty states
 * - In-flight `aria-busy="true"` + `data-busy="true"` with `finally` cleanup
 * - Keyboard shortcuts (`/`, `x`, `Escape` focus restoration on connected `<tr>`)
 * - Scannable Markdown text fallbacks (< 4096 bytes) across all 5 surfaces
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import vm from "node:vm";

import { DemoFrihetClient } from "../demo-client.js";
import {
  buildExpenseReview,
  formatExpenseReviewText,
  type ExpenseReviewViewModel,
} from "../mcp-apps/expense-review.js";
import { renderMcpAppHtml } from "../mcp-apps/html-shell.js";
import {
  buildInvoiceReview,
  formatInvoiceReviewText,
  type InvoiceReviewViewModel,
} from "../mcp-apps/invoice-review.js";
import {
  buildMonthlyBillingReview,
  formatMonthlyBillingReviewText,
} from "../mcp-apps/monthly-billing-review.js";
import {
  buildReconciliationReview,
  formatReconciliationReviewText,
} from "../mcp-apps/reconciliation-review.js";
import {
  buildTodaySummary,
  formatTodaySummaryText,
} from "../mcp-apps/today-summary.js";
import type { McpAppSurfaceId } from "../mcp-apps/view-model.js";

const SURFACES: ReadonlyArray<{
  surface: McpAppSurfaceId;
  toolName: string;
  detailParam: string;
  titleEs: string;
  titleEn: string;
  titleSv: string;
}> = [
  {
    surface: "today-summary",
    toolName: "review_today",
    detailParam: "itemId",
    titleEs: "Resumen operativo «Hoy»",
    titleEn: "Today Operational Summary",
    titleSv: "Daglig översikt «Idag»",
  },
  {
    surface: "monthly-billing-review",
    toolName: "review_monthly_billing",
    detailParam: "itemId",
    titleEs: "Revisión de facturación mensual",
    titleEn: "Monthly Billing Review",
    titleSv: "Granskning av månadsfakturering",
  },
  {
    surface: "invoice-review",
    toolName: "review_invoices",
    detailParam: "invoiceId",
    titleEs: "Revisión de facturas",
    titleEn: "Invoice Review",
    titleSv: "Fakturagranskning",
  },
  {
    surface: "expense-review",
    toolName: "review_expenses",
    detailParam: "expenseId",
    titleEs: "Revisión de gastos",
    titleEn: "Expense Review",
    titleSv: "Utgiftsgranskning",
  },
  {
    surface: "reconciliation-review",
    toolName: "review_reconciliation",
    detailParam: "transactionId",
    titleEs: "Revisión de conciliación bancaria",
    titleEn: "Bank Reconciliation Review",
    titleSv: "Bankavstämning",
  },
];

interface MockEl {
  id: string;
  tagName: string;
  value: string;
  placeholder: string;
  textContent: string;
  innerHTML: string;
  hidden: boolean;
  disabled: boolean;
  checked: boolean;
  indeterminate: boolean;
  isConnected: boolean;
  isContentEditable?: boolean;
  focusCalls: number;
  attrs: Record<string, string>;
  classList: { contains: (cls: string) => boolean };
  style: { setProperty: (k: string, v: string) => void };
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  removeAttribute: (k: string) => void;
  addEventListener: (ev: string, fn: (ev?: unknown) => void) => void;
  dispatch: (ev: string, payload?: Record<string, unknown>) => void;
  querySelectorAll: (sel: string) => MockEl[];
  focus: () => void;
}

function mountPolishDom(html: string, opts: { openai?: Record<string, unknown> } = {}) {
  const match = html.match(/<script>([\s\S]*?)<\/script>/u);
  assert.ok(match?.[1], "Missing inline script");

  const winListeners = new Map<string, Array<(ev: unknown) => void>>();
  const posted: Array<Record<string, unknown>> = [];
  const elements = new Map<string, MockEl>();

  let docRef: { activeElement: MockEl | null } = { activeElement: null };

  const makeEl = (id = "", tagName = "DIV", initialAttrs: Record<string, string> = {}): MockEl => {
    const evMap = new Map<string, Array<(ev?: unknown) => void>>();
    let childrenBySelector: Record<string, MockEl[]> = {};
    let _innerHTML = "";

    const el: MockEl = {
      id,
      tagName,
      value: "",
      placeholder: "",
      textContent: "",
      innerHTML: "",
      hidden: false,
      disabled: false,
      checked: false,
      indeterminate: false,
      isConnected: true,
      focusCalls: 0,
      attrs: { ...initialAttrs },
      classList: { contains: () => false },
      style: { setProperty: () => {} },
      setAttribute: (k, v) => { el.attrs[k] = v; },
      getAttribute: (k) => (k in el.attrs ? el.attrs[k]! : null),
      removeAttribute: (k) => { delete el.attrs[k]; },
      addEventListener: (ev, fn) => {
        const arr = evMap.get(ev) ?? [];
        arr.push(fn);
        evMap.set(ev, arr);
      },
      dispatch: (ev, payload = {}) => {
        const eventObj = {
          target: el,
          stopPropagation: () => {},
          preventDefault: () => {},
          ...payload,
        };
        for (const fn of evMap.get(ev) ?? []) fn(eventObj);
      },
      querySelectorAll: (sel) => childrenBySelector[sel] ?? [],
      focus: () => {
        el.focusCalls += 1;
        docRef.activeElement = el;
        el.dispatch("focus");
      },
    };

    Object.defineProperty(el, "innerHTML", {
      get: () => _innerHTML,
      set: (val: string) => {
        _innerHTML = String(val);
        childrenBySelector = {};
        if (id === "filter-bar") {
          const pills: MockEl[] = [];
          for (const m of _innerHTML.matchAll(/<button[^>]*class="filter-pill"([^>]*)>([\s\S]*?)<\/button>/gu)) {
            const attrStr = m[1] ?? "";
            const attrs: Record<string, string> = {};
            const stM = attrStr.match(/data-status="([^"]*)"/u);
            const clM = attrStr.match(/data-client-filter="([^"]*)"/u);
            const prM = attrStr.match(/aria-pressed="([^"]*)"/u);
            if (stM) attrs["data-status"] = stM[1]!;
            if (clM) attrs["data-client-filter"] = clM[1]!;
            if (prM) attrs["aria-pressed"] = prM[1]!;
            const pill = makeEl("", "BUTTON", attrs);
            pill.textContent = m[2] ?? "";
            pills.push(pill);
          }
          childrenBySelector[".filter-pill"] = pills;
        }
        if (id === "table-region") {
          if (_innerHTML.includes('id="check-all-rows"')) {
            elements.set("check-all-rows", makeEl("check-all-rows", "INPUT"));
          }
          if (_innerHTML.includes('id="btn-reset-filters"')) {
            elements.set("btn-reset-filters", makeEl("btn-reset-filters", "BUTTON"));
          } else {
            elements.delete("btn-reset-filters");
          }
          const boxes: MockEl[] = [];
          for (const m of _innerHTML.matchAll(/<input[^>]*data-check-index="(\d+)"([^>]*)>/gu)) {
            const box = makeEl("", "INPUT", { "data-check-index": m[1]! });
            box.checked = m[0].includes(" checked");
            boxes.push(box);
          }
          childrenBySelector["input.row-check[data-check-index]"] = boxes;
          const rows: MockEl[] = [];
          for (const m of _innerHTML.matchAll(/<tr tabindex="0" data-index="(\d+)"[^>]*>/gu)) {
            rows.push(makeEl("", "TR", { "data-index": m[1]! }));
          }
          childrenBySelector["tbody tr"] = rows;
        }
      },
    });
    return el;
  };

  const getEl = (id: string) => {
    if (!elements.has(id)) {
      const tag = id === "search-input" ? "INPUT" : id.startsWith("btn-") ? "BUTTON" : "DIV";
      elements.set(id, makeEl(id, tag));
    }
    return elements.get(id)!;
  };

  // Pre-seed detail-region hidden=true just like initial DOM
  getEl("detail-region").hidden = true;
  getEl("selection-chip").hidden = true;
  getEl("btn-clear-selection").hidden = true;

  const parentWin = { postMessage: (msg: Record<string, unknown>) => posted.push(msg) };
  const win: Record<string, unknown> = {
    parent: parentWin,
    ...(opts.openai ? { openai: opts.openai } : {}),
    addEventListener: (ev: string, fn: (e: unknown) => void) => {
      const list = winListeners.get(ev) ?? [];
      list.push(fn);
      winListeners.set(ev, list);
    },
  };
  const mainEl = makeEl("main", "MAIN");
  const doc: Record<string, unknown> = {
    documentElement: { lang: "es", scrollWidth: 375, setAttribute: () => {}, style: { setProperty: () => {} } },
    body: { scrollHeight: 480 },
    querySelector: (sel: string) => (sel === "main" ? mainEl : makeEl()),
    querySelectorAll: (sel: string) => (sel.includes("tbody tr") ? getEl("table-region").querySelectorAll("tbody tr") : []),
    getElementById: getEl,
  };
  Object.defineProperty(doc, "activeElement", {
    get: () => docRef.activeElement,
    set: (v: MockEl | null) => { docRef.activeElement = v; },
  });

  vm.runInNewContext(match[1], { window: win, document: doc, Intl, ResizeObserver: undefined });

  return {
    posted,
    getEl,
    hasEl: (id: string) => elements.has(id),
    setActiveElement: (el: MockEl | null) => { docRef.activeElement = el; },
    dispatchWinMsg: (data: unknown) => {
      for (const fn of winListeners.get("message") ?? []) fn({ source: parentWin, data });
    },
    dispatchWinKey: (payload: Record<string, unknown>) => {
      const ev = { preventDefault: () => {}, stopPropagation: () => {}, ...payload };
      for (const fn of winListeners.get("keydown") ?? []) fn(ev);
    },
  };
}

describe("MCP Apps 11/10 Polish — Size, Motion, Ergonomics, State, Keyboard & Fallbacks", () => {
  test("all 5 surfaces stay <= 47,500 bytes and satisfy CSS motion, reduced-motion, coarse-pointer & responsive invariants", () => {
    for (const cfg of SURFACES) {
      const html = renderMcpAppHtml(cfg);
      const bytes = Buffer.byteLength(html, "utf8");
      assert.ok(bytes <= 47_500, `${cfg.surface} exceeded 47,500 byte target (${bytes} bytes)`);
      assert.ok(bytes < 50_000, `${cfg.surface} exceeded 50,000 byte hard limit (${bytes} bytes)`);
      assert.doesNotMatch(html, /https?:\/\//iu);
      assert.doesNotMatch(html, /transition\s*:\s*all\b/iu);
      assert.ok(html.includes("--ease-out:cubic-bezier(0.23,1,0.32,1)"), `${cfg.surface} missing --ease-out`);
      assert.ok(html.includes("scale(0.985)"), `${cfg.surface} missing tactile :active scale(0.985)`);
      assert.ok(html.includes("@media (prefers-reduced-motion:reduce)"), `${cfg.surface} missing reduced-motion rule`);
      assert.ok(html.includes("@media (pointer:coarse)") && html.includes("44px"), `${cfg.surface} missing >= 44px coarse pointer targets`);
      assert.ok(html.includes("@media (max-width:640px)"), `${cfg.surface} missing <= 640px responsive layout`);

      const styleMatch = html.match(/<style>([\s\S]*?)<\/style>/u);
      assert.ok(styleMatch?.[1]);
      const trRuleMatch = styleMatch[1].match(/tbody tr\{([^}]*)\}/u);
      assert.ok(trRuleMatch?.[1], "Missing tbody tr rule");
      assert.doesNotMatch(trRuleMatch[1], /transition|animation/iu, "tbody tr must have zero transition/animation");
    }
  });

  test("persistent selection survives invoice filter pills, hydrates/persists widgetState, and clears via #btn-clear-selection without wiping filters", async () => {
    const html = renderMcpAppHtml(SURFACES[2]!); // invoice-review
    const savedStates: Array<Record<string, unknown>> = [];
    const dom = mountPolishDom(html, {
      openai: {
        widgetState: {
          privateContent: {
            locale: "en",
            q: "Acme",
            statusFilter: "overdue",
            clientFilter: "",
            checkedIds: ["inv_persisted"],
            checkedLabels: { inv_persisted: "F-900 · Persisted Client" },
          },
        },
        setWidgetState: (st: Record<string, unknown>) => savedStates.push(st),
      },
    });

    // Hydrated state immediately reflects search, status pill, selection chip, and clear button
    assert.equal(dom.getEl("search-input").value, "Acme");
    assert.ok(dom.getEl("filter-bar").innerHTML.includes('data-status="overdue" aria-pressed="true"'));
    assert.equal(dom.getEl("selection-chip").hidden, false);
    assert.ok(dom.getEl("selection-chip").textContent.includes("1"));
    assert.equal(dom.getEl("btn-clear-selection").hidden, false);

    // Complete handshake
    const initRpc = dom.posted.find((m) => m.method === "ui/initialize")!;
    dom.dispatchWinMsg({ jsonrpc: "2.0", id: initRpc.id, result: {} });
    await new Promise((r) => setTimeout(r, 10));

    // Deliver ready model with query status overdue
    const api = new DemoFrihetClient();
    const model = await buildInvoiceReview(api, { status: "overdue", locale: "en" });
    dom.getEl("search-input").value = "";
    dom.getEl("search-input").dispatch("input");

    dom.dispatchWinMsg({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: model } });

    // Check first visible row as well -> selection count becomes 2
    const boxes = dom.getEl("table-region").querySelectorAll("input.row-check[data-check-index]");
    assert.ok(boxes.length >= 1);
    boxes[0]!.checked = true;
    boxes[0]!.dispatch("change");
    assert.ok(dom.getEl("selection-chip").textContent.includes("2"));

    // Click another status filter pill ("sent") -> MUST NOT wipe checked rows!
    const sentPill = dom.getEl("filter-bar").querySelectorAll(".filter-pill").find((p) => p.getAttribute("data-status") === "sent")!;
    sentPill.dispatch("click");

    // Verify in-flight busy state on active pill & status-banner while tools/call is pending
    assert.equal(sentPill.getAttribute("aria-busy"), "true");
    assert.equal(sentPill.getAttribute("data-busy"), "true");
    assert.equal(dom.getEl("status-banner").getAttribute("aria-busy"), "true");
    assert.equal(dom.getEl("status-banner").getAttribute("data-busy"), "true");

    // Selection still preserved at 2 while filter changed!
    assert.ok(dom.getEl("selection-chip").textContent.includes("2"));
    assert.match(dom.getEl("btn-attach").textContent, /\(2\)$/u);

    const lastSaved = savedStates.at(-1) as {
      privateContent?: {
        statusFilter?: string;
        clientFilter?: string;
        checkedIds?: string[];
        checkedLabels?: Record<string, string>;
      };
    };
    assert.equal(lastSaved.privateContent?.statusFilter, "sent");
    assert.equal(lastSaved.privateContent?.checkedIds?.length, 2);
    assert.equal(lastSaved.privateContent?.checkedLabels?.inv_persisted, "F-900 · Persisted Client");

    // Resolve tools/call with error -> finally still clears busy flags cleanly
    const sentCall = dom.posted.filter((m) => m.method === "tools/call").at(-1)!;
    dom.dispatchWinMsg({ jsonrpc: "2.0", id: sentCall.id, error: { code: -32000, message: "boom" } });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(sentPill.getAttribute("aria-busy"), null);
    assert.equal(sentPill.getAttribute("data-busy"), null);
    assert.equal(dom.getEl("status-banner").getAttribute("aria-busy"), null);
    assert.equal(dom.getEl("status-banner").getAttribute("data-busy"), null);

    // Clear selection via #btn-clear-selection -> wipes checked rows, preserves active statusFilter!
    dom.getEl("btn-clear-selection").dispatch("click");
    assert.equal(dom.getEl("selection-chip").hidden, true);
    assert.equal(dom.getEl("btn-clear-selection").hidden, true);
    assert.ok(dom.getEl("filter-bar").innerHTML.includes('data-status="sent" aria-pressed="true"'));
    const afterClear = savedStates.at(-1) as { privateContent?: { statusFilter?: string; checkedIds?: string[] } };
    assert.equal(afterClear.privateContent?.statusFilter, "sent");
    assert.equal(afterClear.privateContent?.checkedIds?.length, 0);
  });

  async function readyInvoiceDom(openai?: Record<string, unknown>, opts: { list?: boolean } = {}) {
    const dom = mountPolishDom(renderMcpAppHtml(SURFACES[2]!), openai ? { openai } : {});
    const initRpc = dom.posted.find((m) => m.method === "ui/initialize")!;
    dom.dispatchWinMsg({ jsonrpc: "2.0", id: initRpc.id, result: {} });
    await new Promise((r) => setTimeout(r, 10));
    const model = await buildInvoiceReview(new DemoFrihetClient(), { locale: "en" });
    if (opts.list !== false) dom.dispatchWinMsg({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: model } });
    const check = (i: number) => {
      const boxes = dom.getEl("table-region").querySelectorAll("input.row-check[data-check-index]");
      boxes[i]!.checked = true;
      boxes[i]!.dispatch("change");
    };
    const sent = () => dom.posted.filter((m) => m.method === "ui/update-model-context" || m.method === "ui/message");
    const deliver = (m: unknown) => dom.dispatchWinMsg({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: m } });
    const chip = () => dom.getEl("selection-chip");
    const detailOf = (i: number) => ({
      ...model,
      query: { invoiceId: model.data.rows[i]!.id },
      data: { ...model.data, rows: [model.data.rows[i]!], detail: { heading: "DET", fields: [] } },
    });
    return { dom, model, check, sent, deliver, chip, detailOf };
  }

  test("the selection count reads right with 1 and 2 records in Spanish and Swedish (#405)", async () => {
    for (const [locale, one, two] of [["es", "1 en la selección", "2 en la selección"], ["sv", "1 i urvalet", "2 i urvalet"], ["fr", "1 selected", "2 selected"]] as const) {
      const { deliver, check, chip } = await readyInvoiceDom();
      deliver(await buildInvoiceReview(new DemoFrihetClient(), { locale }));
      check(0);
      assert.equal(chip().textContent, one);
      check(1);
      assert.equal(chip().textContent, two);
    }
  });

  test("#351 stale = absent after a refresh of the same list: pruned then, and never sent", async () => {
    const { dom, model, check, sent, chip } = await readyInvoiceDom();
    check(0);
    check(1);
    assert.equal(chip().textContent, "2 selected");
    // Refresh (same list, same offset) in which record 0 has disappeared
    dom.getEl("btn-refresh").dispatch("click");
    const call = dom.posted.filter((m) => m.method === "tools/call").at(-1)!;
    dom.dispatchWinMsg({ jsonrpc: "2.0", id: call.id, result: { structuredContent: { ...model, data: { ...model.data, rows: model.data.rows.slice(1) } } } });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(chip().textContent, "1 selected", "the vanished record must be pruned on refresh");
    dom.getEl("btn-attach").dispatch("click");
    const ctx = JSON.stringify(sent());
    assert.ok(ctx.includes("Selected 1 record(s)"));
    assert.ok(!ctx.includes(model.data.rows[0]!.id), "vanished id must not be sent");
  });

  test("#351 selection is kept across search, page change and detail (hidden-but-valid is not stale)", async () => {
    const { dom, model, check, deliver, chip } = await readyInvoiceDom();
    check(0);
    assert.equal(chip().textContent, "1 selected");
    // search hides it
    dom.getEl("search-input").value = "zzz-no-such-row";
    dom.getEl("search-input").dispatch("input");
    assert.equal(chip().textContent, "1 selected · 1 not shown");
    dom.getEl("search-input").value = "";
    dom.getEl("search-input").dispatch("input");
    assert.equal(chip().textContent, "1 selected");
    // other page (different offset) without the record
    deliver({ ...model, pagination: { ...model.pagination!, offset: 10 }, data: { ...model.data, rows: model.data.rows.slice(1) } });
    assert.equal(chip().textContent, "1 selected · 1 not shown");
    // detail of another record
    deliver({ ...model, query: { invoiceId: model.data.rows[1]!.id }, data: { ...model.data, rows: [model.data.rows[1]!], detail: { heading: "d", fields: [] } } });
    assert.ok(chip().textContent.startsWith("1 selected"), "detail view keeps the selection");
    assert.ok(chip().textContent.includes("not shown"));
    // back on the original page the record is visible and still selected
    deliver({ ...model });
    assert.equal(chip().textContent, "1 selected");
  });

  test("#351 attach and follow-up send only ids present in fetched data (hydrated unknown ids are held back and counted)", async () => {
    const { dom, check, sent, chip } = await readyInvoiceDom({
      widgetState: { privateContent: { checkedIds: ["ghost_never_fetched"], checkedLabels: { ghost_never_fetched: "GHOST-LABEL" } } },
      setWidgetState: () => {},
    });
    check(0);
    assert.equal(chip().textContent, "2 selected · 1 not shown");
    dom.getEl("btn-attach").dispatch("click");
    dom.getEl("btn-followup").dispatch("click");
    const out = sent();
    assert.equal(out.length, 2);
    for (const m of out) {
      const txt = JSON.stringify(m);
      assert.ok(txt.includes("Selected 1 record(s)"));
      assert.ok(!txt.includes("GHOST-LABEL"));
    }
  });

  test("#351 a host-pushed tool-result after tool-cancelled is discarded until a new tool-input starts", async () => {
    const { dom, model, deliver } = await readyInvoiceDom();
    const title = () => dom.getEl("surface-title").textContent;
    dom.dispatchWinMsg({ jsonrpc: "2.0", method: "ui/notifications/tool-cancelled", params: {} });
    deliver({ ...model, title: "LATE" });
    assert.notEqual(title(), "LATE");
    dom.dispatchWinMsg({ jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: {} } });
    deliver({ ...model, title: "FRESH" });
    assert.equal(title(), "FRESH");
  });

  test("#351 cancellation: an app-initiated tools/call response arriving after tool-cancelled (or superseded by a newer call) is discarded", async () => {
    const { dom, model } = await readyInvoiceDom();
    const title = () => dom.getEl("surface-title").textContent;
    const calls = () => dom.posted.filter((m) => m.method === "tools/call");
    dom.getEl("btn-refresh").dispatch("click");
    dom.dispatchWinMsg({ jsonrpc: "2.0", id: calls().at(-1)!.id, result: { structuredContent: { ...model, title: "LIVE RESPONSE" } } });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(title(), "LIVE RESPONSE");

    dom.getEl("btn-refresh").dispatch("click");
    const pendingId = calls().at(-1)!.id;
    dom.dispatchWinMsg({ jsonrpc: "2.0", method: "ui/notifications/tool-cancelled", params: {} });
    dom.dispatchWinMsg({ jsonrpc: "2.0", id: pendingId, result: { structuredContent: { ...model, title: "LATE RESPONSE" } } });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(title(), "LIVE RESPONSE");
    assert.equal(dom.getEl("btn-refresh").getAttribute("aria-busy"), null);
    assert.equal(dom.getEl("status-banner").getAttribute("data-kind"), "warn");

    dom.getEl("btn-refresh").dispatch("click");
    const olderId = calls().at(-1)!.id;
    dom.getEl("btn-refresh").dispatch("click");
    const newerId = calls().at(-1)!.id;
    dom.dispatchWinMsg({ jsonrpc: "2.0", id: newerId, result: { structuredContent: { ...model, title: "NEWER" } } });
    dom.dispatchWinMsg({ jsonrpc: "2.0", id: olderId, result: { structuredContent: { ...model, title: "OLDER" } } });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(title(), "NEWER");
  });

  test("#392 F1: the highlighted row is tracked by id, so a row inserted above never retargets what follow-up sends", async () => {
    const { dom, model, deliver } = await readyInvoiceDom();
    const rows = model.data.rows;
    dom.getEl("table-region").querySelectorAll("tbody tr")[1]!.dispatch("click");
    const call = dom.posted.filter((m) => m.method === "tools/call").at(-1)!;
    dom.dispatchWinMsg({ jsonrpc: "2.0", id: call.id, error: { code: -1, message: "detail failed" } });
    await new Promise((r) => setTimeout(r, 10));
    const inserted = { ...rows[0]!, id: "inv_X_NEVER_CLICKED" };
    deliver({ ...model, data: { ...model.data, rows: [rows[0]!, inserted, ...rows.slice(1)] } });
    assert.ok(dom.getEl("table-region").innerHTML.includes('data-index="2" aria-selected="true"'), "highlight follows the record, not the index");
    dom.getEl("btn-followup").dispatch("click");
    const txt = JSON.stringify(dom.posted.filter((m) => m.method === "ui/message"));
    assert.ok(txt.includes(rows[1]!.id), "the clicked record is what gets sent");
    assert.ok(!txt.includes("inv_X_NEVER_CLICKED"), "a record the user never selected must not be sent");
    // the clicked record disappears: the highlight is cleared and nothing is sent
    deliver({ ...model, data: { ...model.data, rows: rows.filter((r) => r.id !== rows[1]!.id) } });
    assert.equal(dom.getEl("btn-followup").disabled, true);
  });

  test("#392 F2: a smaller page size of the same query is a different list, so a valid selection is not pruned", async () => {
    const { model, check, deliver, chip } = await readyInvoiceDom();
    check(model.data.rows.length - 1);
    deliver(await buildInvoiceReview(new DemoFrihetClient(), { locale: "en", limit: 2 }));
    assert.equal(chip().textContent, "1 selected · 1 not shown");
  });

  test("#392 F3: an older app response never overwrites newer host state (tool-input or tool-result)", async () => {
    const { dom, model, deliver } = await readyInvoiceDom();
    const title = () => dom.getEl("surface-title").textContent;
    const calls = () => dom.posted.filter((m) => m.method === "tools/call");
    dom.getEl("btn-refresh").dispatch("click");
    const id1 = calls().at(-1)!.id;
    dom.dispatchWinMsg({ jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: {} } });
    deliver({ ...model, title: "HOST-FRESH" });
    dom.dispatchWinMsg({ jsonrpc: "2.0", id: id1, result: { structuredContent: { ...model, title: "APP-OLD" } } });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(title(), "HOST-FRESH");
    dom.getEl("btn-refresh").dispatch("click");
    const id2 = calls().at(-1)!.id;
    deliver({ ...model, title: "HOST-FRESH-2" });
    dom.dispatchWinMsg({ jsonrpc: "2.0", id: id2, result: { structuredContent: { ...model, title: "APP-OLD-2" } } });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(title(), "HOST-FRESH-2", "a host tool-result alone also supersedes an in-flight app call");
    dom.getEl("btn-refresh").dispatch("click");
    const id3 = calls().at(-1)!.id;
    dom.dispatchWinMsg({ jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: {} } });
    dom.dispatchWinMsg({ jsonrpc: "2.0", id: id3, result: { structuredContent: { ...model, title: "APP-OLD-3" } } });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(title(), "HOST-FRESH-2", "a host tool-input alone also supersedes an in-flight app call");
  });

  test("#392 F4: the label that gets sent comes from the latest fetched row, not from widgetState, even when the row is filtered out", async () => {
    const m0 = await buildInvoiceReview(new DemoFrihetClient(), { locale: "en" });
    const rid = m0.data.rows[0]!.id;
    const { dom, sent } = await readyInvoiceDom({
      widgetState: { privateContent: { q: "zzz-hide", checkedIds: [rid], checkedLabels: { [rid]: "STALE-HYDRATED-LABEL draft 1 EUR" } } },
      setWidgetState: () => {},
    });
    dom.getEl("btn-attach").dispatch("click");
    const txt = JSON.stringify(sent());
    assert.ok(txt.includes("Selected 1 record(s)"));
    assert.ok(!txt.includes("STALE-HYDRATED-LABEL"));
  });

  test("#392 F5: a check made in a detail view is bound to that detail, and chip and sent text agree", async () => {
    // P6: the very first model is a detail
    const a = await readyInvoiceDom(undefined, { list: false });
    a.deliver(a.detailOf(1));
    a.check(0);
    assert.equal(a.chip().textContent, "1 selected");
    a.dom.getEl("btn-attach").dispatch("click");
    assert.ok(JSON.stringify(a.sent()).includes("Selected 1 record(s)"), "what the chip counts must be what is sent");
    // P7: record checked in the detail of an off-list record survives the list being re-delivered
    const b = await readyInvoiceDom();
    const z = { ...b.model.data.rows[0]!, id: "inv_Z_offlist" };
    b.deliver({ ...b.model, query: { invoiceId: z.id }, data: { ...b.model.data, rows: [z], detail: { heading: "Z", fields: [] } } });
    b.check(0);
    b.deliver({ ...b.model });
    assert.equal(b.chip().textContent, "1 selected · 1 not shown");
  });

  test("#392 F7: tool-input-partial does not reopen the post-cancel gate", async () => {
    const { dom, model, deliver } = await readyInvoiceDom();
    dom.dispatchWinMsg({ jsonrpc: "2.0", method: "ui/notifications/tool-cancelled", params: {} });
    dom.dispatchWinMsg({ jsonrpc: "2.0", method: "ui/notifications/tool-input-partial", params: { arguments: {} } });
    deliver({ ...model, title: "STALE-OF-CANCELLED" });
    assert.notEqual(dom.getEl("surface-title").textContent, "STALE-OF-CANCELLED");
  });

  test("#392 F9: a detail model never rebinds a list selection, and a transient error model never prunes", async () => {
    const { model, check, deliver, chip, detailOf } = await readyInvoiceDom();
    check(0);
    deliver(detailOf(0)); // detail of the selected record must not move it to the detail key
    deliver({ ...model, data: { ...model.data, rows: model.data.rows.slice(1) } }); // list re-fetched without it
    assert.equal(chip().textContent, "", "vanished record is pruned by the same-list re-fetch");
    check(0);
    deliver({ ...model, state: "error", error: { code: "unavailable", message: "x", remediation: "retry" }, data: { ...model.data, rows: [] } });
    assert.ok(chip().textContent.startsWith("1 selected"), "an error model must not prune");
  });

  test("#392 R2-1: a host tool-result discarded by the cancel gate does not invalidate the user's later Refresh", async () => {
    const { dom, model, deliver } = await readyInvoiceDom();
    const title = () => dom.getEl("surface-title").textContent;
    dom.dispatchWinMsg({ jsonrpc: "2.0", method: "ui/notifications/tool-cancelled", params: {} });
    dom.getEl("btn-refresh").dispatch("click");
    const id = dom.posted.filter((m) => m.method === "tools/call").at(-1)!.id;
    deliver({ ...model, title: "LATE-CANCELLED" });
    assert.notEqual(title(), "LATE-CANCELLED");
    dom.dispatchWinMsg({ jsonrpc: "2.0", id, result: { structuredContent: { ...model, title: "USER-FRESH" } } });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(title(), "USER-FRESH");
  });

  test("#392 R2-5: tool-input-partial does not invalidate in-flight user requests (only a full tool-input does)", async () => {
    const { dom, model } = await readyInvoiceDom();
    const title = () => dom.getEl("surface-title").textContent;
    dom.getEl("btn-refresh").dispatch("click");
    const id = dom.posted.filter((m) => m.method === "tools/call").at(-1)!.id;
    dom.dispatchWinMsg({ jsonrpc: "2.0", method: "ui/notifications/tool-input-partial", params: { arguments: {} } });
    dom.dispatchWinMsg({ jsonrpc: "2.0", id, result: { structuredContent: { ...model, title: "USER-REFRESH" } } });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(title(), "USER-REFRESH");
  });

  test("#392 R2-3: the label sent is refreshed from the latest fetched row, including a detail model", async () => {
    const { dom, model, check, deliver, sent } = await readyInvoiceDom();
    check(0);
    const row = model.data.rows[0]!;
    deliver({ ...model, query: { invoiceId: row.id }, data: { ...model.data, rows: [{ ...row, cells: { ...row.cells, status: "CHANGED-STATUS" } }], detail: { heading: "DET", fields: [] } } });
    dom.getEl("btn-attach").dispatch("click");
    assert.ok(JSON.stringify(sent()).includes("CHANGED-STATUS"));
  });

  test("#392 R2-2: a hydrated id that first appears in a detail view is sent when the chip counts it", async () => {
    const m0 = await buildInvoiceReview(new DemoFrihetClient(), { locale: "en" });
    const rid = m0.data.rows[1]!.id;
    const { dom, deliver, detailOf, chip, sent } = await readyInvoiceDom(
      { widgetState: { privateContent: { checkedIds: [rid], checkedLabels: { [rid]: "HYDRATED" } } }, setWidgetState: () => {} },
      { list: false },
    );
    deliver(detailOf(1));
    assert.equal(chip().textContent, "1 selected");
    dom.getEl("btn-attach").dispatch("click");
    const txt = JSON.stringify(sent());
    assert.ok(txt.includes("Selected 1 record(s)"));
    assert.ok(!txt.includes("HYDRATED"));
  });

  test("renders actionable filtered-empty (#btn-reset-filters) vs calm workspace-empty state", async () => {
    const html = renderMcpAppHtml(SURFACES[3]!); // expense-review
    const dom = mountPolishDom(html);
    const initRpc = dom.posted.find((m) => m.method === "ui/initialize")!;
    dom.dispatchWinMsg({ jsonrpc: "2.0", id: initRpc.id, result: {} });
    await new Promise((r) => setTimeout(r, 10));

    const model: ExpenseReviewViewModel = await buildExpenseReview(new DemoFrihetClient(), { locale: "es" });
    dom.dispatchWinMsg({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: model } });
    assert.ok(dom.getEl("table-region").querySelectorAll("tbody tr").length > 0);

    // Search for non-matching term -> filtered-empty with #btn-reset-filters
    dom.getEl("search-input").value = "zzzz-nonexistent";
    dom.getEl("search-input").dispatch("input");
    assert.ok(dom.getEl("table-region").innerHTML.includes('class="empty-state"'));
    assert.equal(dom.hasEl("btn-reset-filters"), true);

    // Click #btn-reset-filters -> restores rows cleanly
    dom.getEl("btn-reset-filters").dispatch("click");
    assert.equal(dom.getEl("search-input").value, "");
    assert.ok(dom.getEl("table-region").querySelectorAll("tbody tr").length > 0);

    // Workspace-empty (0 rows, no active filter/search) -> calm empty-workspace state, NO #btn-reset-filters
    const emptyModel: ExpenseReviewViewModel = {
      ...model,
      state: "empty",
      pagination: { ...model.pagination, returned: 0, total: 0 },
      data: { ...model.data, rows: [] },
    };
    dom.dispatchWinMsg({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: emptyModel } });
    assert.ok(dom.getEl("table-region").innerHTML.includes("empty-workspace"));
    assert.equal(dom.hasEl("btn-reset-filters"), false);
  });

  test("keyboard shortcuts (/ search focus, x row toggle, Escape focus restoration only when connected)", async () => {
    const html = renderMcpAppHtml(SURFACES[2]!); // invoice-review
    const dom = mountPolishDom(html);
    const initRpc = dom.posted.find((m) => m.method === "ui/initialize")!;
    dom.dispatchWinMsg({ jsonrpc: "2.0", id: initRpc.id, result: {} });
    await new Promise((r) => setTimeout(r, 10));

    const model: InvoiceReviewViewModel = await buildInvoiceReview(new DemoFrihetClient(), { limit: 5, locale: "en" });
    dom.dispatchWinMsg({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: model } });

    // `/` outside input focuses #search-input
    dom.setActiveElement(null);
    dom.dispatchWinKey({ key: "/" });
    assert.equal(dom.getEl("search-input").focusCalls, 1);

    // `/` and `x` inside INPUT/TEXTAREA/SELECT do NOT hijack
    const textArea = { tagName: "TEXTAREA", focusCalls: 0 };
    dom.setActiveElement(textArea as unknown as MockEl);
    dom.dispatchWinKey({ key: "/", target: textArea });
    assert.equal(dom.getEl("search-input").focusCalls, 1);

    const trs = dom.getEl("table-region").querySelectorAll("tbody tr");
    assert.ok(trs.length >= 2);
    // Focus row 0 and press `x` -> toggles checkbox 0
    trs[0]!.focus();
    trs[0]!.dispatch("keydown", { key: "x" });
    const boxes = dom.getEl("table-region").querySelectorAll("input.row-check[data-check-index]");
    assert.equal(boxes[0]!.checked, true);
    assert.ok(dom.getEl("selection-chip").textContent.includes("1"));

    // Open detail for row 0, then press Escape -> closes detail & restores focus to trs[0]
    const detailModel = await buildInvoiceReview(new DemoFrihetClient(), { invoiceId: model.data.rows[0]!.id, locale: "en" });
    // Simulate detail panel visible without replacing existing rows array
    dom.getEl("detail-region").hidden = false;
    const focusBeforeEsc = trs[0]!.focusCalls;
    dom.dispatchWinKey({ key: "Escape" });
    assert.equal(dom.getEl("detail-region").hidden, true);
    assert.equal(trs[0]!.focusCalls, focusBeforeEsc + 1);

    // If previously active row is disconnected (isConnected === false), Escape closes detail WITHOUT calling .focus()
    dom.getEl("detail-region").hidden = false;
    trs[0]!.isConnected = false;
    dom.dispatchWinKey({ key: "Escape" });
    assert.equal(dom.getEl("detail-region").hidden, true);
    assert.equal(trs[0]!.focusCalls, focusBeforeEsc + 1);
    assert.ok(detailModel.data.detail);
  });

  test("all 5 text fallbacks stay strictly < 4096 bytes with scannable Markdown KPIs even on 25-row stress payloads", async () => {
    const api = new DemoFrihetClient();
    const builders = [
      ["today-summary", () => buildTodaySummary(api, { limit: 25, locale: "es" }).then(formatTodaySummaryText)],
      ["monthly-billing-review", () => buildMonthlyBillingReview(api, { targetMonth: "2026-07", limit: 25, locale: "es" }).then(formatMonthlyBillingReviewText)],
      ["invoice-review", () => buildInvoiceReview(api, { limit: 25, locale: "en" }).then(formatInvoiceReviewText)],
      ["expense-review", () => buildExpenseReview(api, { limit: 25, locale: "sv" }).then(formatExpenseReviewText)],
      ["reconciliation-review", () => buildReconciliationReview(api, { limit: 25, locale: "ja" }).then(formatReconciliationReviewText)],
    ] as const;

    for (const [name, run] of builders) {
      const txt = await run();
      const bytes = Buffer.byteLength(txt, "utf8");
      assert.ok(bytes > 80 && bytes < 4096, `${name} text fallback out of bounds: ${bytes} bytes`);
      assert.match(txt, /^## /u, `${name} fallback should use scannable Markdown heading`);
      assert.match(txt, /^### /mu, `${name} fallback should use structured KPI/section headings`);
    }

    // Stress test: 25 huge invoice rows with long names must still clamp cleanly < 4096 bytes
    const hugeInv = await buildInvoiceReview(api, { limit: 25, locale: "es" });
    const stressed = {
      ...hugeInv,
      data: {
        ...hugeInv.data,
        rows: Array.from({ length: 25 }, (_, i) => ({
          ...hugeInv.data.rows[0]!,
          id: `inv_stress_${i}`,
          cells: {
            ...hugeInv.data.rows[0]!.cells,
            number: `F2026-${1000 + i}`,
            client: `Empresa Internacional Muy Larga de Consultoría y Arquitectura Tecnológica ${i} SL`,
          },
        })),
      },
    };
    const stressedTxt = formatInvoiceReviewText(stressed);
    const stressedBytes = Buffer.byteLength(stressedTxt, "utf8");
    assert.ok(stressedBytes < 4096, `25-row stressed invoice fallback exceeded 4096 bytes (${stressedBytes})`);
    assert.ok(stressedTxt.includes("Provenance:"));
  });
});
