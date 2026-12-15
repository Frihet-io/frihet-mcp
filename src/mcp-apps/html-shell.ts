/**
 * Reproducible single-file HTML5 MCP App shell (SEP-1865, `text/html;profile=mcp-app`).
 *
 * Design & security invariants:
 * - Strict default-deny CSP (`default-src 'none'`; `connect-src 'none'`; zero external scripts/fetches).
 * - Zero secrets, API keys, tokens, or `node:*` imports.
 * - Theme support across system `color-scheme` (`light-dark()` + `@media (prefers-color-scheme: dark)`),
 *   host context theme toggles (`data-theme`), and sanitized `--*` CSS host variables.
 * - `@container` responsive table -> stacked mobile cards (Modern Web Guidance pattern).
 * - Full keyboard navigation, ARIA live announcements, ES/EN i18n, and zero-write `postMessage` bridge.
 *
 * IMPORTANT for `check-no-analytics-emitters.mjs`: the inline script deliberately avoids
 * network calls, timers, and emitter-named identifiers (`track`, `page`, `identify`, `group`,
 * `screen`, `register`, `unregister`, `alias`, `capture`).
 */

import { MCP_APP_PROTOCOL_VERSION } from "./negotiation.js";
import {
  MCP_APP_LOCALES,
  normalizeMcpAppLocale,
  type McpAppLocale,
  type McpAppSurfaceId,
} from "./view-model.js";

export interface McpAppHtmlConfig {
  readonly surface: McpAppSurfaceId;
  readonly toolName: string;
  readonly titleEs: string;
  readonly titleEn: string;
  readonly titleSv?: string;
  readonly detailParam?: string;
  readonly initialLocale?: McpAppLocale;
}

function escapeHtmlText(text: string): string {
  return text
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;");
}

function safeJsonEmbed(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</gu, "\\u003c")
    .replace(/>/gu, "\\u003e")
    .replace(/&/gu, "\\u0026")
    .replace(/\u2028/gu, "\\u2028")
    .replace(/\u2029/gu, "\\u2029");
}

/**
 * Compute the deterministic lowercase SHA-256 hex digest of a generated MCP App HTML artifact
 * using Web Crypto (compatible across Node.js and Cloudflare Workers).
 */
export async function computeMcpAppHtmlSha256(html: string): Promise<string> {
  const bytes = new TextEncoder().encode(html);
  const webCrypto = (globalThis as unknown as {
    crypto: { subtle: { digest(algorithm: string, data: Uint8Array): Promise<ArrayBuffer> } };
  }).crypto;
  const hashBuffer = await webCrypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hashBuffer))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Build a reproducible self-contained HTML5 document for an MCP App view surface.
 */
export function renderMcpAppHtml(config: McpAppHtmlConfig): string {
  const initialLocale: McpAppLocale = config.initialLocale
    ? normalizeMcpAppLocale(config.initialLocale)
    : "es";
  const pageTitle = escapeHtmlText(
    initialLocale === "es"
      ? config.titleEs
      : initialLocale === "sv"
        ? (config.titleSv ?? config.titleEn)
        : config.titleEn,
  );
  const embeddedConfig = safeJsonEmbed({
    surface: config.surface,
    toolName: config.toolName,
    detailParam: config.detailParam ?? null,
    titleEs: config.titleEs,
    titleEn: config.titleEn,
    titleSv: config.titleSv ?? config.titleEn,
    supportedLocales: MCP_APP_LOCALES,
    initialLocale,
    protocolVersion: MCP_APP_PROTOCOL_VERSION,
  });

  return `<!DOCTYPE html>
<html lang="${initialLocale}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="description" content="${pageTitle} — Read-only Frihet ERP review surface">
  <meta name="color-scheme" content="light dark">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'">
  <title>${pageTitle}</title>
  <style>
    /* hallmark: modern-minimal frihet-mcp-apps 2026 */
    :root{color-scheme:light dark;--bg-canvas:#fafafa;--bg-surface:#ffffff;--bg-subtle:#f4f4f5;--bg-hover:#f0f0f2;--text-primary:#111111;--text-secondary:#52525b;--border-hairline:#e4e4e7;--border-strong:#171717;--badge-ok-bg:#ecfdf5;--badge-ok-fg:#065f46;--badge-warn-bg:#fffbeb;--badge-warn-fg:#92400e;--badge-bad-bg:#fef2f2;--badge-bad-fg:#991b1b;--badge-neutral-bg:#f4f4f5;--badge-neutral-fg:#3f3f46;--focus-ring:#171717;--font-sans:-apple-system,BlinkMacSystemFont,"Helvetica Neue",Helvetica,Arial,sans-serif;--font-mono:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;--radius-md:8px;--radius-sm:6px}
    @media (prefers-color-scheme: dark){:root:not([data-theme="light"]){--bg-canvas:#0d0d0e;--bg-surface:#161618;--bg-subtle:#1f1f23;--bg-hover:#27272c;--text-primary:#f4f4f5;--text-secondary:#a1a1aa;--border-hairline:#2e2e34;--border-strong:#f4f4f5;--badge-ok-bg:#052e23;--badge-ok-fg:#6ee7b7;--badge-warn-bg:#422006;--badge-warn-fg:#fcd34d;--badge-bad-bg:#450a0a;--badge-bad-fg:#fca5a5;--badge-neutral-bg:#27272a;--badge-neutral-fg:#d4d4d8;--focus-ring:#fafafa}}
    html[data-theme="dark"]{--bg-canvas:#0d0d0e;--bg-surface:#161618;--bg-subtle:#1f1f23;--bg-hover:#27272c;--text-primary:#f4f4f5;--text-secondary:#a1a1aa;--border-hairline:#2e2e34;--border-strong:#f4f4f5;--badge-ok-bg:#052e23;--badge-ok-fg:#6ee7b7;--badge-warn-bg:#422006;--badge-warn-fg:#fcd34d;--badge-bad-bg:#450a0a;--badge-bad-fg:#fca5a5;--badge-neutral-bg:#27272a;--badge-neutral-fg:#d4d4d8;--focus-ring:#fafafa}
    *,*::before,*::after{box-sizing:border-box}
    html,body{overflow-x:clip}
    body{margin:0;padding:16px;background:light-dark(var(--bg-canvas),var(--bg-canvas));color:var(--text-primary);font-family:var(--font-sans);font-size:14px;line-height:1.5;-webkit-font-smoothing:antialiased}
    .app-shell{max-width:960px;margin:0 auto;display:flex;flex-direction:column;gap:12px}
    .app-header{background:var(--bg-surface);color:var(--text-primary);border:1px solid var(--border-hairline);border-radius:var(--radius-md);padding:12px 16px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px}
    .brand-row{display:flex;align-items:center;gap:12px;min-width:0}
    .brand-mark{width:28px;height:28px;border-radius:50%;background:var(--border-strong);color:var(--bg-surface);display:inline-flex;align-items:center;justify-content:center;font-weight:700;font-size:13px;flex-shrink:0}
    h1{margin:0;font-size:16px;font-weight:600;letter-spacing:-0.01em;text-wrap:balance}
    .subtitle{margin:2px 0 0;font-size:12px;color:var(--text-secondary)}
    .toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
    button{font-family:inherit;font-size:12px;font-weight:500;border:1px solid var(--border-hairline);border-radius:var(--radius-sm);background:transparent;color:var(--text-primary);padding:8px 12px;cursor:pointer}
    button:hover:not(:disabled){background:var(--bg-hover);border-color:var(--border-strong)}
    button:active:not(:disabled){transform:translateY(1px)}
    button.primary{background:var(--border-strong);color:var(--bg-surface);border-color:var(--border-strong)}
    .search-input{font-family:inherit;font-size:12px;border:1px solid var(--border-hairline);border-radius:var(--radius-sm);background:var(--bg-surface);color:var(--text-primary);padding:6px 10px;min-width:140px}
    .filter-bar{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
    .filter-pill{font-size:11px;padding:4px 10px;border-radius:999px;border:1px solid var(--border-hairline);background:var(--bg-surface);color:var(--text-secondary)}
    .filter-pill[aria-pressed="true"]{background:var(--border-strong);color:var(--bg-surface);border-color:var(--border-strong)}
    .row-check-col{width:32px;text-align:center}
    .row-check{width:15px;height:15px;accent-color:var(--border-strong);cursor:pointer;vertical-align:middle}
    button:disabled{opacity:0.45;cursor:not-allowed}
    :focus-visible{outline:2px solid var(--focus-ring);outline-offset:2px}
    .summary-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px}
    .metric-card{background:var(--bg-surface);color:var(--text-primary);border:1px solid var(--border-hairline);border-radius:var(--radius-md);padding:12px 16px}
    .metric-label{font-size:12px;font-weight:500;color:var(--text-secondary);margin-bottom:4px}
    .metric-value{font-size:18px;font-weight:600;font-variant-numeric:tabular-nums}
    .metric-note{font-size:11px;color:var(--text-secondary);margin-top:2px}
    .status-banner{background:var(--bg-surface);color:var(--text-primary);border:1px solid var(--border-hairline);border-radius:var(--radius-md);padding:12px 16px;font-size:13px}
    .status-banner[data-kind="bad"]{background:var(--badge-bad-bg);color:var(--badge-bad-fg);border-color:currentColor}
    .status-banner[data-kind="warn"]{background:var(--badge-warn-bg);color:var(--badge-warn-fg);border-color:currentColor}
    .table-wrapper{container-type:inline-size;container-name:frihet-table;background:var(--bg-surface);color:var(--text-primary);border:1px solid var(--border-hairline);border-radius:var(--radius-md);overflow:auto}
    table{width:100%;border-collapse:collapse;text-align:left;font-variant-numeric:tabular-nums}
    thead th{position:sticky;top:0;background:var(--bg-subtle);color:var(--text-secondary);font-size:12px;font-weight:600;padding:8px 12px;border-bottom:1px solid var(--border-hairline);white-space:nowrap}
    tbody tr{border-bottom:1px solid var(--border-hairline);cursor:pointer}
    tbody tr:last-child{border-bottom:none}
    tbody tr:hover,tbody tr[aria-selected="true"]{background:var(--bg-hover)}
    tbody td{padding:8px 12px;vertical-align:top;font-size:13px}
    .num{text-align:right;font-family:var(--font-mono);white-space:nowrap}
    .badge{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;background:var(--badge-neutral-bg);color:var(--badge-neutral-fg)}
    .badge.ok{background:var(--badge-ok-bg);color:var(--badge-ok-fg)}
    .badge.warn{background:var(--badge-warn-bg);color:var(--badge-warn-fg)}
    .badge.bad{background:var(--badge-bad-bg);color:var(--badge-bad-fg)}
    .detail-panel{background:var(--bg-surface);color:var(--text-primary);border:1px solid var(--border-strong);border-radius:var(--radius-md);padding:12px 16px}
    .detail-header{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:12px}
    .detail-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px 12px;margin-bottom:12px}
    .detail-kv-label{font-size:11px;color:var(--text-secondary)}
    .detail-kv-value{font-size:13px;font-weight:500;word-break:break-word}
    .provenance-footer{display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;font-size:11px;color:var(--text-secondary);padding:4px 2px}
    @container frihet-table (max-width: 599px) {
      table,thead,tbody,tr,th,td{display:block;width:100%}
      thead{display:none}
      tbody tr{padding:8px 12px;border-bottom:1px solid var(--border-hairline)}
      tbody td{display:flex;justify-content:space-between;gap:12px;padding:4px 0;text-align:right}
      tbody td::before{content:attr(data-label);font-weight:600;color:var(--text-secondary);text-align:left}
      .num{text-align:right}
    }
  </style>
</head>
<body>
  <main class="app-shell" aria-busy="true">
    <header class="app-header">
      <div class="brand-row">
        <span class="brand-mark" aria-hidden="true">F</span>
        <div>
          <h1 id="surface-title">${pageTitle}</h1>
          <p class="subtitle" id="surface-subtitle"></p>
        </div>
      </div>
      <div class="toolbar">
        <input type="search" id="search-input" class="search-input" aria-label="Search rows" />
        <button type="button" id="btn-locale" aria-label="Switch language">ES / EN / SV</button>
        <button type="button" id="btn-refresh"></button>
        <button type="button" id="btn-open-app" disabled></button>
        <button type="button" id="btn-followup" disabled></button>
        <button type="button" id="btn-attach" class="primary" disabled></button>
      </div>
    </header>

    <section id="summary-cards" class="summary-grid" aria-label="Resumen"></section>
    <div id="filter-bar" class="filter-bar" hidden aria-label="Filters"></div>
    <div id="status-banner" class="status-banner" role="status" aria-live="polite"></div>
    <div id="table-region" class="table-wrapper" tabindex="0" role="region" aria-labelledby="surface-title"></div>
    <section id="detail-region" class="detail-panel" hidden aria-live="polite"></section>

    <nav class="toolbar" aria-label="Pagination">
      <button type="button" id="btn-prev" disabled></button>
      <span id="page-indicator" class="subtitle"></span>
      <button type="button" id="btn-next" disabled></button>
    </nav>

    <footer class="provenance-footer" id="provenance-footer"></footer>
  </main>

  <script>
    (function () {
      "use strict";
      var SHELL_CFG = ${embeddedConfig};
      var locale = SHELL_CFG.initialLocale;
      var currentModel = null;
      var selectedIndex = -1;
      var checkedRows = Object.create(null);
      var activeStatusFilter = "";
      var activeClientFilter = "";
      var searchQuery = "";
      var nextRpcId = 1;
      var pendingRequests = Object.create(null);
      var bridgeReady = false;
      var DETAIL_QUERY_KEYS = ["invoiceId", "transactionId", "expenseId", "itemId"];
      var INVOICE_STATUS_OPTIONS = ["", "draft", "sent", "overdue", "paid"];
      var BCP47_BY_LOCALE = {
        "es": "es-ES", "en": "en-US", "sv": "sv-SE", "pt-BR": "pt-BR",
        "fr": "fr-FR", "de": "de-DE", "it": "it-IT", "nb": "nb-NO",
        "da": "da-DK", "fi": "fi-FI", "nl": "nl-NL", "tr": "tr-TR",
        "pl": "pl-PL", "ro": "ro-RO", "el": "el-GR", "hu": "hu-HU", "ja": "ja-JP"
      };

      var COPY = {
        es: {
          loading: "Esperando datos autorizados de Frihet…",
          refresh: "Actualizar",
          attach: "Adjuntar al contexto",
          prev: "Anterior",
          next: "Siguiente",
          close: "Cerrar detalle",
          openDetail: "Ver detalle",
          noRows: "No hay registros que coincidan con el filtro actual.",
          readOnlyNotice: "Vista de solo lectura · ninguna acción ejecuta escrituras automáticamente.",
          demoTag: "MODO DEMO (fixtures sintéticos)",
          liveTag: "API LIVE AUTORIZADA",
          staleTag: "DATOS DESACTUALIZADOS",
          freshTag: "ESTADO FRESCO",
          missing: "Sin dato",
          unavailable: "No disponible",
          cancelled: "Consulta cancelada por el usuario o el cliente.",
          attached: "Selección adjuntada al contexto de la conversación (solo lectura).",
          followupBtn: "Preparar en chat",
          followupSent: "Solicitud enviada al chat para revisión antes de confirmar.",
          rpcError: "No se pudo completar la petición al servidor MCP.",
          filterAll: "Todas",
          filterDraft: "Borrador",
          filterSent: "Enviadas",
          filterOverdue: "Vencidas",
          filterPaid: "Cobradas",
          filterDuplicates: "Posibles duplicados",
          filterNoReceipt: "Sin justificante",
          selectRowLabel: "Seleccionar fila",
          selectAllLabel: "Seleccionar página",
          openApp: "Abrir en Frihet",
          openLinkFailed: "El cliente no permite abrir enlaces externos. URL segura: ",
          searchPlaceholder: "Buscar…",
          streamingPartial: "Recibiendo entrada…",
          streamingInput: "Entrada lista"
        },
        en: {
          loading: "Waiting for authorized Frihet data…",
          refresh: "Refresh",
          attach: "Attach to context",
          prev: "Previous",
          next: "Next",
          close: "Close detail",
          openDetail: "Inspect detail",
          noRows: "No records match the current filter.",
          readOnlyNotice: "Read-only review surface · rendering and navigation perform zero writes.",
          demoTag: "DEMO MODE (synthetic fixtures)",
          liveTag: "AUTHORIZED LIVE API",
          staleTag: "STALE SNAPSHOT",
          freshTag: "FRESH STATE",
          missing: "Missing",
          unavailable: "Unavailable",
          cancelled: "Tool call cancelled by client or operator.",
          attached: "Selection attached to conversation context (read-only).",
          followupBtn: "Prepare in chat",
          followupSent: "Follow-up prompt sent to chat for explicit confirmation.",
          rpcError: "Unable to complete the MCP server request.",
          filterAll: "All",
          filterDraft: "Draft",
          filterSent: "Sent",
          filterOverdue: "Overdue",
          filterPaid: "Paid",
          filterDuplicates: "Possible duplicates",
          filterNoReceipt: "Without receipt",
          selectRowLabel: "Select row",
          selectAllLabel: "Select page",
          openApp: "Open in Frihet",
          openLinkFailed: "Host declined opening external link. Safe URL: ",
          searchPlaceholder: "Search…",
          streamingPartial: "Streaming input…",
          streamingInput: "Input ready"
        },
        sv: {
          loading: "Väntar på auktoriserad data från Frihet…",
          refresh: "Uppdatera",
          attach: "Bifoga till kontext",
          prev: "Föregående",
          next: "Nästa",
          close: "Stäng detalj",
          openDetail: "Granska detalj",
          noRows: "Inga poster matchar aktuellt filter.",
          readOnlyNotice: "Skrivskyddad vy · visning och navigering utför inga ändringar.",
          demoTag: "DEMOLÄGE (syntetiska data)",
          liveTag: "AUKTORISERAT LIVE-API",
          staleTag: "INAKTUELL ÖGONBLICKSBILD",
          freshTag: "AKTUELL STATUS",
          missing: "Saknas",
          unavailable: "Ej tillgänglig",
          cancelled: "Verktygsanrop avbrutet av användare eller klient.",
          attached: "Urval bifogat i konversationskontexten (skrivskyddat).",
          followupBtn: "Förbered i chatt",
          followupSent: "Uppföljningsfråga skickad till chatten för bekräftelse.",
          rpcError: "Det gick inte att slutföra anropet till MCP-servern.",
          filterAll: "Alla",
          filterDraft: "Utkast",
          filterSent: "Skickade",
          filterOverdue: "Förfallna",
          filterPaid: "Betalda",
          filterDuplicates: "Möjliga dubbletter",
          filterNoReceipt: "Utan kvitto",
          selectRowLabel: "Välj rad",
          selectAllLabel: "Välj sida",
          openApp: "Öppna i Frihet",
          openLinkFailed: "Klienten nekade extern länk. Säker URL: ",
          searchPlaceholder: "Sök…",
          streamingPartial: "Strömmar indata…",
          streamingInput: "Indata klar"
        },
        "pt-BR": { refresh: "Atualizar", attach: "Anexar ao contexto", followupBtn: "Preparar no chat", prev: "Anterior", next: "Próxima", missing: "Ausente", unavailable: "Indisponível" },
        fr: { refresh: "Actualiser", attach: "Joindre au contexte", followupBtn: "Préparer dans le chat", prev: "Précédent", next: "Suivant", missing: "Manquant", unavailable: "Indisponible" },
        de: { refresh: "Aktualisieren", attach: "Zum Kontext hinzufügen", followupBtn: "Im Chat vorbereiten", prev: "Zurück", next: "Weiter", missing: "Fehlend", unavailable: "Nicht verfügbar" },
        it: { refresh: "Aggiorna", attach: "Allega al contesto", followupBtn: "Prepara in chat", prev: "Precedente", next: "Successivo", missing: "Mancante", unavailable: "Non disponibile" },
        nb: { refresh: "Oppdater", attach: "Legg ved kontekst", followupBtn: "Forbered i chat", prev: "Forrige", next: "Neste", missing: "Mangler", unavailable: "Utilgjengelig" },
        da: { refresh: "Opdater", attach: "Vedhæft til kontekst", followupBtn: "Forbered i chat", prev: "Forrige", next: "Næste", missing: "Mangler", unavailable: "Ikke tilgængelig" },
        fi: { refresh: "Päivitä", attach: "Liitä kontekstiin", followupBtn: "Valmistele chatissa", prev: "Edellinen", next: "Seuraava", missing: "Puuttuu", unavailable: "Ei saatavilla" },
        nl: { refresh: "Vernieuwen", attach: "Aan context toevoegen", followupBtn: "In chat voorbereiden", prev: "Vorige", next: "Volgende", missing: "Ontbreekt", unavailable: "Niet beschikbaar" },
        tr: { refresh: "Yenile", attach: "Bağlama ekle", followupBtn: "Sohbette hazırla", prev: "Önceki", next: "Sonraki", missing: "Eksik", unavailable: "Kullanılamıyor" },
        pl: { refresh: "Odśwież", attach: "Dołącz do kontekstu", followupBtn: "Przygotuj na czacie", prev: "Poprzednia", next: "Następna", missing: "Brak", unavailable: "Niedostępne" },
        ro: { refresh: "Actualizează", attach: "Atașează la context", followupBtn: "Pregătește în chat", prev: "Înapoi", next: "Înainte", missing: "Lipsă", unavailable: "Indisponibil" },
        el: { refresh: "Ανανέωση", attach: "Προσθήκη στο πλαίσιο", followupBtn: "Προετοιμασία στη συνομιλία", prev: "Προηγούμενη", next: "Επόμενη", missing: "Λείπει", unavailable: "Μη διαθέσιμο" },
        hu: { refresh: "Frissítés", attach: "Csatolás kontextushoz", followupBtn: "Előkészítés chaten", prev: "Előző", next: "Következő", missing: "Hiányzik", unavailable: "Nem elérhető" },
        ja: { refresh: "更新", attach: "コンテキストに添付", followupBtn: "チャットで準備", prev: "前へ", next: "次へ", missing: "未入力", unavailable: "利用不可" }
      };

      function byId(id) { return document.getElementById(id); }
      function t(key) {
        if (COPY[locale] && COPY[locale][key]) return COPY[locale][key];
        if (locale === "es") return COPY.es[key] || key;
        return COPY.en[key] || COPY.es[key] || key;
      }

      function escapeText(value) {
        return String(value == null ? "" : value)
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#39;");
      }

      function fmtTriState(tri) {
        if (!tri || typeof tri !== "object") return t("unavailable");
        if (tri.kind === "missing") return t("missing");
        if (tri.kind === "unavailable" || typeof tri.amount !== "number") return t("unavailable");
        try {
          var bcp47 = BCP47_BY_LOCALE[locale] || "en-US";
          return new Intl.NumberFormat(bcp47, {
            style: "currency",
            currency: tri.currency || "EUR",
            minimumFractionDigits: 2,
            maximumFractionDigits: 2
          }).format(tri.amount);
        } catch (_err) {
          return tri.amount.toFixed(2) + " " + (tri.currency || "EUR");
        }
      }

      function postToHost(payload) {
        if (window.parent && window.parent !== window) {
          window.parent.postMessage(payload, "*");
        }
      }

      function showRpcBannerError(customMessage) {
        var banner = byId("status-banner");
        if (!banner) return;
        banner.setAttribute("data-kind", "bad");
        banner.textContent = customMessage || t("rpcError");
      }

      function handleToolCallResult(res) {
        if (!res || typeof res !== "object") {
          showRpcBannerError();
          return;
        }
        if (res.isError === true && !res.structuredContent) {
          showRpcBannerError();
          return;
        }
        var payload = res.structuredContent || res;
        if (payload && typeof payload === "object" && typeof payload.surface === "string") {
          renderViewModel(payload);
        } else if (res.isError === true || (payload && (payload.error || payload.isError))) {
          showRpcBannerError();
        }
      }

      function buildToolArgs(extra, stripDetailKeys) {
        var base = {};
        if (currentModel && currentModel.query && typeof currentModel.query === "object") {
          var qKeys = Object.keys(currentModel.query);
          for (var i = 0; i < qKeys.length; i++) {
            var qk = qKeys[i];
            if (stripDetailKeys && DETAIL_QUERY_KEYS.indexOf(qk) !== -1) continue;
            var qv = currentModel.query[qk];
            if (qv !== undefined && qv !== null && qv !== "") base[qk] = qv;
          }
        }
        var merged = Object.assign(base, extra || {});
        if (merged.status === "" || merged.status === undefined) delete merged.status;
        return merged;
      }

      function sendRpcRequest(method, params) {
        var id = "app_" + String(nextRpcId++);
        return new Promise(function (resolve, reject) {
          pendingRequests[id] = { resolve: resolve, reject: reject };
          postToHost({ jsonrpc: "2.0", id: id, method: method, params: params || {} });
        });
      }

      function applyHostContext(ctx) {
        if (!ctx || typeof ctx !== "object") return;
        if (ctx.theme === "dark" || ctx.theme === "light") {
          document.documentElement.setAttribute("data-theme", ctx.theme);
        }
        if (ctx.styles && ctx.styles.variables && typeof ctx.styles.variables === "object") {
          var entries = Object.entries(ctx.styles.variables);
          for (var i = 0; i < entries.length; i++) {
            var k = entries[i][0];
            var v = entries[i][1];
            if (/^--[a-z0-9-]{2,64}$/i.test(k) && typeof v === "string" && /^[#(),.%a-zA-Z0-9\\s\\/-]{1,80}$/.test(v)) {
              document.documentElement.style.setProperty(k, v);
            }
          }
        }
      }

      function notifySize() {
        var root = document.documentElement;
        postToHost({
          jsonrpc: "2.0",
          method: "ui/notifications/size-changed",
          params: { width: Math.ceil(root.scrollWidth), height: Math.ceil(document.body.scrollHeight + 16) }
        });
      }

      function badgeClassForStatus(status) {
        var s = String(status || "").toLowerCase();
        if (s === "paid" || s === "matched" || s === "reconciled" || s === "fresh" || s === "deductible" || s === "yes" || s === "sí" || s === "ja" || s === "low" || s === "baja" || s === "låg" || s === "original" || s === "ready" || s === "ready_to_draft" || s === "consistent" || s === "open") return "badge ok";
        if (s === "overdue" || s === "expired" || s === "denied" || s === "error" || s === "high" || s === "alta" || s === "hög" || s === "blocked_period" || s === "closed" || s.indexOf("dup") !== -1) return "badge bad";
        if (s === "sent" || s === "pending" || s === "stale" || s === "unmatched" || s === "medium" || s === "media" || s === "medel" || s === "ocr" || s === "none" || s === "sin adjunto" || s === "saknas" || s === "already_billed" || s === "requires_user_choice" || s === "requires_user_rate" || s === "varies_requires_user_choice") return "badge warn";
        return "badge";
      }

      function isSupportedLocale(loc) {
        return Boolean(loc && (SHELL_CFG.supportedLocales ? SHELL_CFG.supportedLocales.indexOf(loc) !== -1 : (loc === "es" || loc === "en" || loc === "sv")));
      }

      function safeAppUrl(u) {
        if (typeof u !== "string") return "";
        var idx = u.indexOf("//app.frihet.io/");
        if (idx === -1) return "";
        if (idx === 0 || (idx === 6 && u.slice(0, 6) === "https:")) return u;
        return "";
      }

      function hydrateWidgetState() {
        try {
          var oai = window.openai;
          var ws = oai && oai.widgetState;
          if (!ws || typeof ws !== "object") return;
          var priv = ws.privateContent && typeof ws.privateContent === "object" ? ws.privateContent : ws;
          if (typeof priv.locale === "string" && isSupportedLocale(priv.locale)) {
            locale = priv.locale;
            document.documentElement.lang = locale;
          }
          if (typeof priv.q === "string") {
            searchQuery = priv.q;
            var sEl = byId("search-input");
            if (sEl) sEl.value = searchQuery;
          }
          if (Array.isArray(priv.checkedIds)) {
            for (var wi = 0; wi < priv.checkedIds.length; wi++) {
              var wid = priv.checkedIds[wi];
              if (typeof wid === "string" && wid) checkedRows[wid] = wid;
            }
          }
        } catch (_e) {}
      }

      function persistWidgetState() {
        try {
          var oai = window.openai;
          if (!oai || typeof oai.setWidgetState !== "function") return;
          oai.setWidgetState({
            modelContent: buildSelectionSummary(),
            privateContent: { locale: locale, q: searchQuery, checkedIds: checkedIdsList() }
          });
        } catch (_e) {}
      }

      function renderCards(cards) {
        var box = byId("summary-cards");
        if (!Array.isArray(cards) || cards.length === 0) {
          box.innerHTML = "";
          return;
        }
        box.innerHTML = cards.map(function (c) {
          return '<div class="metric-card">'
            + '<div class="metric-label">' + escapeText(c.label) + '</div>'
            + '<div class="metric-value">' + escapeText(c.value) + '</div>'
            + (c.note ? '<div class="metric-note">' + escapeText(c.note) + '</div>' : '')
            + '</div>';
        }).join("");
      }

      function renderDetail(detail) {
        var panel = byId("detail-region");
        if (!detail) {
          panel.hidden = true;
          panel.innerHTML = "";
          return;
        }
        panel.hidden = false;
        var rowsHtml = Array.isArray(detail.fields) ? detail.fields.map(function (f) {
          return '<div><div class="detail-kv-label">' + escapeText(f.label) + '</div>'
            + '<div class="detail-kv-value">' + escapeText(f.value) + '</div></div>';
        }).join("") : "";
        var itemsHtml = "";
        if (Array.isArray(detail.items) && detail.items.length > 0) {
          var itemCols = Array.isArray(detail.itemColumns) && detail.itemColumns.length > 0
            ? detail.itemColumns
            : [
                { key: "description", label: locale === "es" ? "Concepto" : locale === "sv" ? "Beskrivning" : "Description" },
                { key: "quantity", label: locale === "es" ? "Cant." : locale === "sv" ? "Antal" : "Qty", numeric: true },
                { key: "unitPrice", label: locale === "es" ? "Precio" : locale === "sv" ? "Á-pris" : "Unit price", numeric: true }
              ];
          var itemHeadHtml = itemCols.map(function (c) {
            return '<th scope="col"' + (c.numeric ? ' class="num"' : '') + '>' + escapeText(c.label) + '</th>';
          }).join("");
          var itemBodyHtml = detail.items.map(function (it) {
            return '<tr>' + itemCols.map(function (c) {
              var rawVal = it && typeof it === "object" ? it[c.key] : "";
              var cls = c.numeric ? ' class="num"' : '';
              var inner = c.badge
                ? '<span class="' + badgeClassForStatus(rawVal) + '">' + escapeText(rawVal) + '</span>'
                : escapeText(rawVal);
              return '<td' + cls + ' data-label="' + escapeText(c.label) + '">' + inner + '</td>';
            }).join("") + '</tr>';
          }).join("");
          itemsHtml = '<table><thead><tr>' + itemHeadHtml + '</tr></thead><tbody>' + itemBodyHtml + '</tbody></table>';
        }
        panel.innerHTML = '<div class="detail-header">'
          + '<div><h2 style="margin:0;font-size:15px;">' + escapeText(detail.heading) + '</h2>'
          + (detail.subheading ? '<p class="subtitle">' + escapeText(detail.subheading) + '</p>' : '')
          + '</div>'
          + '<button type="button" id="btn-close-detail">' + escapeText(t("close")) + '</button>'
          + '</div>'
          + '<div class="detail-grid">' + rowsHtml + '</div>'
          + itemsHtml;
        var closeBtn = byId("btn-close-detail");
        if (closeBtn) {
          closeBtn.addEventListener("click", function () {
            selectedIndex = -1;
            renderDetail(null);
            updateActionButtons();
            notifySize();
          });
        }
      }

      function checkedIdsList() {
        return Object.keys(checkedRows).filter(function (id) { return Boolean(checkedRows[id]); });
      }

      function cellDisplayText(cell) {
        if (cell && typeof cell === "object" && "display" in cell) return String(cell.display || "");
        return cell == null ? "" : String(cell);
      }

      function formatRowSelectionLabel(row) {
        var rId = row && typeof row.id === "string" ? row.id : "";
        var cells = (row && row.cells) || {};
        var parts = [
          cellDisplayText(cells.number) || cellDisplayText(cells.source) || rId,
          cellDisplayText(cells.client) || cellDisplayText(cells.vendor) || cellDisplayText(cells.title) || cellDisplayText(cells.description),
          cellDisplayText(cells.status) || cellDisplayText(cells.priority) || cellDisplayText(cells.readiness),
          cellDisplayText(cells.total) || cellDisplayText(cells.amount)
        ].filter(Boolean);
        return parts.join(" · ");
      }

      function filterDisplayRows(rows) {
        if (!Array.isArray(rows)) return [];
        var out = rows;
        if (SHELL_CFG.surface === "today-summary" && activeClientFilter) {
          out = out.filter(function (r) { return r && r.category === activeClientFilter; });
        } else if (SHELL_CFG.surface === "monthly-billing-review" && activeClientFilter) {
          out = out.filter(function (r) { return r && r.sourceKind === activeClientFilter; });
        } else if (SHELL_CFG.surface === "expense-review" && activeClientFilter === "duplicates") {
          out = out.filter(function (r) { return Boolean(r && r.duplicateCandidateOf); });
        } else if (SHELL_CFG.surface === "expense-review" && activeClientFilter === "no_receipt") {
          out = out.filter(function (r) { return r && r.receiptProvenance === "not_recorded"; });
        }
        var q = String(searchQuery || "").trim().toLowerCase();
        if (q) {
          out = out.filter(function (r) {
            if (!r) return false;
            if (typeof r.id === "string" && r.id.toLowerCase().indexOf(q) !== -1) return true;
            var c = r.cells || {};
            var ks = Object.keys(c);
            for (var k = 0; k < ks.length; k++) {
              if (cellDisplayText(c[ks[k]]).toLowerCase().indexOf(q) !== -1) return true;
            }
            return false;
          });
        }
        return out;
      }

      function renderFilterBar() {
        var bar = byId("filter-bar");
        if (!bar) return;
        if (SHELL_CFG.surface === "invoice-review") {
          bar.hidden = false;
          var labels = {
            "": t("filterAll"),
            "draft": t("filterDraft"),
            "sent": t("filterSent"),
            "overdue": t("filterOverdue"),
            "paid": t("filterPaid")
          };
          bar.innerHTML = INVOICE_STATUS_OPTIONS.map(function (st) {
            var active = activeStatusFilter === st ? "true" : "false";
            return '<button type="button" class="filter-pill" data-status="' + escapeText(st) + '" aria-pressed="' + active + '">' + escapeText(labels[st] || st) + '</button>';
          }).join("");
          var btns = bar.querySelectorAll(".filter-pill");
          for (var i = 0; i < btns.length; i++) {
            (function (btn) {
              btn.addEventListener("click", function () {
                var nextStatus = btn.getAttribute("data-status") || "";
                activeStatusFilter = nextStatus;
                checkedRows = Object.create(null);
                selectedIndex = -1;
                renderFilterBar();
                updateActionButtons();
                if (!bridgeReady) return;
                var limit = (currentModel && currentModel.pagination && currentModel.pagination.limit) || 10;
                sendRpcRequest("tools/call", {
                  name: SHELL_CFG.toolName,
                  arguments: buildToolArgs({ status: nextStatus, offset: 0, limit: limit, locale: locale }, true)
                }).then(function (res) {
                  handleToolCallResult(res);
                }).catch(function () { showRpcBannerError(); });
              });
            })(btns[i]);
          }
          return;
        }

        if (SHELL_CFG.surface === "today-summary" || SHELL_CFG.surface === "expense-review" || SHELL_CFG.surface === "monthly-billing-review") {
          var rows = (currentModel && currentModel.data && currentModel.data.rows) || [];
          var pillSpecs = [{ key: "", label: t("filterAll") }];
          if (SHELL_CFG.surface === "today-summary") {
            var seenCats = Object.create(null);
            for (var c = 0; c < rows.length; c++) {
              var cat = rows[c] && rows[c].category;
              if (typeof cat === "string" && cat && !seenCats[cat]) {
                seenCats[cat] = true;
                pillSpecs.push({ key: cat, label: cat.replace(/_/g, " ") });
              }
            }
          } else if (SHELL_CFG.surface === "monthly-billing-review") {
            var seenSrc = Object.create(null);
            for (var sc = 0; sc < rows.length; sc++) {
              var sk = rows[sc] && rows[sc].sourceKind;
              if (typeof sk === "string" && sk && !seenSrc[sk]) {
                seenSrc[sk] = true;
                pillSpecs.push({ key: sk, label: (rows[sc].cells && rows[sc].cells.source) || sk.replace(/_/g, " ") });
              }
            }
          } else {
            pillSpecs.push({ key: "duplicates", label: t("filterDuplicates") });
            pillSpecs.push({ key: "no_receipt", label: t("filterNoReceipt") });
          }
          if (pillSpecs.length <= 1) {
            bar.hidden = true;
            bar.innerHTML = "";
            return;
          }
          bar.hidden = false;
          bar.innerHTML = pillSpecs.map(function (sp) {
            var active = activeClientFilter === sp.key ? "true" : "false";
            return '<button type="button" class="filter-pill" data-client-filter="' + escapeText(sp.key) + '" aria-pressed="' + active + '">' + escapeText(sp.label) + '</button>';
          }).join("");
          var localBtns = bar.querySelectorAll(".filter-pill");
          for (var j = 0; j < localBtns.length; j++) {
            (function (btn) {
              btn.addEventListener("click", function () {
                activeClientFilter = btn.getAttribute("data-client-filter") || "";
                selectedIndex = -1;
                if (currentModel) renderViewModel(currentModel);
              });
            })(localBtns[j]);
          }
          return;
        }

        bar.hidden = true;
        bar.innerHTML = "";
      }

      function resolveActiveAppUrl() {
        if (!currentModel || !currentModel.data) return "";
        var rows = filterDisplayRows(currentModel.data.rows || []);
        var selected = selectedIndex >= 0 && selectedIndex < rows.length ? rows[selectedIndex] : null;
        if (selected && selected.appUrl) {
          var sUrl = safeAppUrl(selected.appUrl);
          if (sUrl) return sUrl;
        }
        if (currentModel.data.detail && currentModel.data.detail.appUrl) {
          var dUrl = safeAppUrl(currentModel.data.detail.appUrl);
          if (dUrl) return dUrl;
        }
        var checked = checkedIdsList();
        if (checked.length > 0) {
          for (var i = 0; i < rows.length; i++) {
            if (rows[i] && rows[i].id && checkedRows[rows[i].id] && rows[i].appUrl) {
              var cUrl = safeAppUrl(rows[i].appUrl);
              if (cUrl) return cUrl;
            }
          }
        }
        return safeAppUrl(currentModel.data.appUrl);
      }

      function updateActionButtons() {
        var searchInputEl = byId("search-input");
        var btnRefresh = byId("btn-refresh");
        var btnOpenApp = byId("btn-open-app");
        var btnFollowup = byId("btn-followup");
        var btnAttach = byId("btn-attach");
        var btnPrev = byId("btn-prev");
        var btnNext = byId("btn-next");
        if (searchInputEl) searchInputEl.placeholder = t("searchPlaceholder");
        btnRefresh.textContent = t("refresh");
        var checkedCount = checkedIdsList().length;
        if (btnOpenApp) {
          btnOpenApp.textContent = "\u2197 " + t("openApp");
          btnOpenApp.disabled = !(bridgeReady && Boolean(resolveActiveAppUrl()));
        }
        if (btnFollowup) btnFollowup.textContent = checkedCount > 0 ? t("followupBtn") + " (" + checkedCount + ")" : t("followupBtn");
        btnAttach.textContent = checkedCount > 0 ? t("attach") + " (" + checkedCount + ")" : t("attach");
        btnPrev.textContent = t("prev");
        btnNext.textContent = t("next");

        var rawRows = (currentModel && currentModel.data && currentModel.data.rows) || [];
        var rows = filterDisplayRows(rawRows);
        var hasSelection = selectedIndex >= 0 && selectedIndex < rows.length;
        var canAct = Boolean(bridgeReady && (checkedCount > 0 || hasSelection || (currentModel && currentModel.data && currentModel.data.detail)));
        if (btnFollowup) btnFollowup.disabled = !canAct;
        btnAttach.disabled = !canAct;

        if (currentModel && currentModel.pagination) {
          var p = currentModel.pagination;
          btnPrev.disabled = !(bridgeReady && p.offset > 0);
          btnNext.disabled = !(bridgeReady && p.hasMore);
          byId("page-indicator").textContent =
            p.returned + " / " + p.total + " (offset " + p.offset + ")";
        }
      }

      function selectRow(idx, inspectRemote) {
        var rows = filterDisplayRows((currentModel && currentModel.data && currentModel.data.rows) || []);
        if (idx < 0 || idx >= rows.length) return;
        selectedIndex = idx;
        var trList = document.querySelectorAll("#table-region tbody tr");
        for (var i = 0; i < trList.length; i++) {
          trList[i].setAttribute("aria-selected", i === idx ? "true" : "false");
        }
        var row = rows[idx];
        var detailArgs = row.detailArgs || null;
        if (!detailArgs && SHELL_CFG.detailParam && row.id) {
          detailArgs = {};
          detailArgs[SHELL_CFG.detailParam] = row.id;
        }
        updateActionButtons();
        if (inspectRemote && bridgeReady && detailArgs) {
          sendRpcRequest("tools/call", {
            name: SHELL_CFG.toolName,
            arguments: buildToolArgs(Object.assign({ locale: locale }, detailArgs), true)
          }).then(function (res) {
            handleToolCallResult(res);
          }).catch(function () { showRpcBannerError(); });
        }
      }

      function buildSummaryCards(model) {
        var data = model.data || {};
        if (Array.isArray(data.cards)) return data.cards;
        return [];
      }

      function buildTableSpec(model) {
        var data = model.data || {};
        var cols = Array.isArray(data.columns) ? data.columns : [];
        var rows = filterDisplayRows(Array.isArray(data.rows) ? data.rows : []);
        return { cols: cols, rows: rows };
      }

      function renderViewModel(model) {
        if (!model || typeof model !== "object") return;
        currentModel = model;
        if (model.locale && (SHELL_CFG.supportedLocales ? SHELL_CFG.supportedLocales.indexOf(model.locale) !== -1 : (model.locale === "es" || model.locale === "en" || model.locale === "sv"))) {
          locale = model.locale;
        }
        document.documentElement.lang = locale;
        document.querySelector("main").setAttribute("aria-busy", "false");
        var defaultTitle = locale === "es"
          ? SHELL_CFG.titleEs
          : locale === "sv"
            ? (SHELL_CFG.titleSv || SHELL_CFG.titleEn)
            : SHELL_CFG.titleEn;
        byId("surface-title").textContent = model.title || defaultTitle;
        byId("surface-subtitle").textContent = model.subtitle || "";

        var banner = byId("status-banner");
        var recoveryState = typeof model.state === "string" ? model.state : "ready";
        banner.setAttribute("data-recovery-state", recoveryState);
        if (model.error && typeof model.error === "object") {
          banner.setAttribute("data-kind", model.state === "stale" ? "warn" : "bad");
          banner.textContent = [model.error.message, model.error.remediation].filter(Boolean).join(" ") || t("rpcError");
        } else if (typeof model.error === "string" || model.isError === true) {
          banner.setAttribute("data-kind", "bad");
          banner.textContent = t("rpcError");
        } else if (model.provenance && model.provenance.freshness === "stale") {
          banner.setAttribute("data-recovery-state", "stale");
          banner.setAttribute("data-kind", "warn");
          banner.textContent = t("staleTag") + " · " + t("readOnlyNotice");
        } else if (model.state === "empty") {
          banner.removeAttribute("data-kind");
          banner.textContent = t("noRows");
        } else {
          banner.removeAttribute("data-kind");
          banner.textContent = t("readOnlyNotice");
        }

        activeStatusFilter = (model.query && typeof model.query.status === "string") ? model.query.status : "";
        renderFilterBar();
        renderCards(buildSummaryCards(model));
        var spec = buildTableSpec(model);
        var region = byId("table-region");
        if (spec.rows.length === 0 || spec.cols.length === 0) {
          region.innerHTML = "";
        } else {
          var thHtml = '<th scope="col" class="row-check-col"><input type="checkbox" class="row-check" id="check-all-rows" aria-label="' + escapeText(t("selectAllLabel")) + '" /></th>' + spec.cols.map(function (c) {
            return '<th scope="col"' + (c.numeric ? ' class="num"' : '') + '>' + escapeText(c.label) + '</th>';
          }).join("");
          var bodyHtml = spec.rows.map(function (row, idx) {
            var rowId = row && typeof row.id === "string" ? row.id : "";
            if (rowId && checkedRows[rowId]) checkedRows[rowId] = formatRowSelectionLabel(row);
            var isChecked = rowId && checkedRows[rowId] ? " checked" : "";
            var checkCell = '<td class="row-check-col"><input type="checkbox" class="row-check" data-check-index="' + idx + '"' + isChecked + ' aria-label="' + escapeText(t("selectRowLabel")) + ' ' + escapeText(rowId || String(idx + 1)) + '" /></td>';
            var cells = spec.cols.map(function (c) {
              var cell = row.cells && row.cells[c.key];
              var text = cell && typeof cell === "object" && "display" in cell ? cell.display : cell;
              var cls = c.numeric ? ' class="num"' : '';
              var rendered = c.badge
                ? '<span class="' + badgeClassForStatus(text) + '">' + escapeText(text) + '</span>'
                : escapeText(text);
              return '<td' + cls + ' data-label="' + escapeText(c.label) + '">' + rendered + '</td>';
            }).join("");
            return '<tr tabindex="0" data-index="' + idx + '" aria-selected="' + (idx === selectedIndex ? "true" : "false") + '">' + checkCell + cells + '</tr>';
          }).join("");
          region.innerHTML = '<table><thead><tr>' + thHtml + '</tr></thead><tbody>' + bodyHtml + '</tbody></table>';

          var checkAll = byId("check-all-rows");
          var rowBoxes = region.querySelectorAll("input.row-check[data-check-index]");
          function syncHeaderCheck() {
            if (!checkAll || rowBoxes.length === 0) return;
            var onCount = 0;
            for (var k = 0; k < rowBoxes.length; k++) {
              if (rowBoxes[k].checked) onCount++;
            }
            checkAll.checked = onCount === rowBoxes.length;
            checkAll.indeterminate = onCount > 0 && onCount < rowBoxes.length;
          }
          syncHeaderCheck();
          if (checkAll) {
            checkAll.addEventListener("click", function (ev) { ev.stopPropagation(); });
            checkAll.addEventListener("change", function () {
              for (var k = 0; k < spec.rows.length; k++) {
                var r = spec.rows[k];
                var rId = r && typeof r.id === "string" ? r.id : "";
                if (!rId) continue;
                if (checkAll.checked) checkedRows[rId] = formatRowSelectionLabel(r);
                else delete checkedRows[rId];
              }
              for (var m = 0; m < rowBoxes.length; m++) rowBoxes[m].checked = checkAll.checked;
              syncHeaderCheck();
              updateActionButtons();
              persistWidgetState();
            });
          }
          for (var cIdx = 0; cIdx < rowBoxes.length; cIdx++) {
            (function (box) {
              box.addEventListener("click", function (ev) { ev.stopPropagation(); });
              box.addEventListener("keydown", function (ev) { if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation(); });
              box.addEventListener("change", function () {
                var rIdx = Number(box.getAttribute("data-check-index"));
                var r = spec.rows[rIdx];
                var rId = r && typeof r.id === "string" ? r.id : "";
                if (rId) {
                  if (box.checked) checkedRows[rId] = formatRowSelectionLabel(r);
                  else delete checkedRows[rId];
                }
                syncHeaderCheck();
                updateActionButtons();
                persistWidgetState();
              });
            })(rowBoxes[cIdx]);
          }

          var trList = region.querySelectorAll("tbody tr");
          for (var i = 0; i < trList.length; i++) {
            (function (tr, idx) {
              tr.addEventListener("click", function () { selectRow(idx, true); });
              tr.addEventListener("keydown", function (ev) {
                if (ev.target && (ev.target.tagName === "INPUT" || (ev.target.classList && ev.target.classList.contains("row-check")))) return;
                if (ev.key === "ArrowDown" && idx + 1 < trList.length) {
                  ev.preventDefault();
                  trList[idx + 1].focus();
                  selectRow(idx + 1, false);
                } else if (ev.key === "ArrowUp" && idx > 0) {
                  ev.preventDefault();
                  trList[idx - 1].focus();
                  selectRow(idx - 1, false);
                } else if (ev.key === "Enter" || ev.key === " ") {
                  ev.preventDefault();
                  selectRow(idx, true);
                } else if (ev.key === "Escape") {
                  renderDetail(null);
                  selectedIndex = -1;
                  updateActionButtons();
                }
              });
            })(trList[i], i);
          }
        }

        renderDetail(model.data && model.data.detail ? model.data.detail : null);

        var footer = byId("provenance-footer");
        if (model.provenance) {
          var p = model.provenance;
          footer.innerHTML = '<span>' + escapeText(p.source === "demo_fixture" ? t("demoTag") : t("liveTag"))
            + ' · ' + escapeText((p.tools || []).join(", ")) + '</span>'
            + '<span>' + escapeText((p.freshness === "stale" ? t("staleTag") : t("freshTag")) + " · " + p.fetchedAt) + '</span>';
        }
        updateActionButtons();
        notifySize();
      }

      var searchInputEl = byId("search-input");
      if (searchInputEl) {
        searchInputEl.addEventListener("input", function () {
          searchQuery = typeof searchInputEl.value === "string" ? searchInputEl.value : "";
          selectedIndex = -1;
          if (currentModel) renderViewModel(currentModel);
          persistWidgetState();
        });
      }

      byId("btn-locale").addEventListener("click", function () {
        locale = locale === "es" ? "en" : locale === "en" ? "sv" : "es";
        persistWidgetState();
        if (bridgeReady) {
          var localeArgs = {
            locale: locale,
            limit: (currentModel && currentModel.pagination && currentModel.pagination.limit) || undefined
          };
          if (SHELL_CFG.surface !== "today-summary" && SHELL_CFG.surface !== "monthly-billing-review") {
            localeArgs.offset = (currentModel && currentModel.pagination && currentModel.pagination.offset) || 0;
          }
          if (SHELL_CFG.surface === "monthly-billing-review" && currentModel && currentModel.query && currentModel.query.targetMonth) {
            localeArgs.targetMonth = currentModel.query.targetMonth;
          }
          sendRpcRequest("tools/call", {
            name: SHELL_CFG.toolName,
            arguments: buildToolArgs(localeArgs, false)
          }).then(function (res) { handleToolCallResult(res); })
            .catch(function () { showRpcBannerError(); });
        } else if (currentModel) {
          renderViewModel(currentModel);
        }
      });

      byId("btn-refresh").addEventListener("click", function () {
        if (!bridgeReady) return;
        var limit = (currentModel && currentModel.pagination && currentModel.pagination.limit) || 10;
        var refreshArgs = { locale: locale, limit: limit };
        if (SHELL_CFG.surface !== "today-summary" && SHELL_CFG.surface !== "monthly-billing-review") {
          refreshArgs.offset = (currentModel && currentModel.pagination && currentModel.pagination.offset) || 0;
        }
        if (SHELL_CFG.surface === "monthly-billing-review" && currentModel && currentModel.query && currentModel.query.targetMonth) {
          refreshArgs.targetMonth = currentModel.query.targetMonth;
        }
        sendRpcRequest("tools/call", {
          name: SHELL_CFG.toolName,
          arguments: buildToolArgs(refreshArgs, false)
        }).then(function (res) {
          handleToolCallResult(res);
        }).catch(function () { showRpcBannerError(); });
      });

      byId("btn-prev").addEventListener("click", function () {
        if (!bridgeReady || !currentModel || !currentModel.pagination) return;
        var nextOffset = Math.max(0, currentModel.pagination.offset - currentModel.pagination.limit);
        sendRpcRequest("tools/call", {
          name: SHELL_CFG.toolName,
          arguments: buildToolArgs({ locale: locale, offset: nextOffset, limit: currentModel.pagination.limit }, true)
        }).then(function (res) {
          handleToolCallResult(res);
        }).catch(function () { showRpcBannerError(); });
      });

      byId("btn-next").addEventListener("click", function () {
        if (!bridgeReady || !currentModel || !currentModel.pagination || !currentModel.pagination.hasMore) return;
        var nextOffset = currentModel.pagination.offset + currentModel.pagination.limit;
        sendRpcRequest("tools/call", {
          name: SHELL_CFG.toolName,
          arguments: buildToolArgs({ locale: locale, offset: nextOffset, limit: currentModel.pagination.limit }, true)
        }).then(function (res) {
          handleToolCallResult(res);
        }).catch(function () { showRpcBannerError(); });
      });

      function buildSelectionSummary() {
        var checkedIds = checkedIdsList();
        var rows = filterDisplayRows((currentModel && currentModel.data && currentModel.data.rows) || []);
        var selected = selectedIndex >= 0 && selectedIndex < rows.length ? rows[selectedIndex] : null;
        var detail = currentModel && currentModel.data && currentModel.data.detail;
        if (checkedIds.length > 0) {
          return "Selected " + checkedIds.length + " record(s) on " + SHELL_CFG.surface + " (read-only): " + checkedIds.map(function (id) { return checkedRows[id]; }).join("; ");
        }
        if (detail) {
          return "Selected record: " + detail.heading + " (surface=" + SHELL_CFG.surface + ", read-only)";
        }
        if (selected) {
          return "Selected row id=" + selected.id + " (surface=" + SHELL_CFG.surface + ", read-only)";
        }
        return "";
      }

      var openAppBtnEl = byId("btn-open-app");
      if (openAppBtnEl) {
        openAppBtnEl.addEventListener("click", function () {
          if (!bridgeReady || !currentModel) return;
          var safeUrl = resolveActiveAppUrl();
          if (!safeUrl) return;
          sendRpcRequest("ui/open-link", { url: safeUrl }).catch(function () {
            var banner = byId("status-banner");
            if (!banner) return;
            banner.setAttribute("data-kind", "warn");
            banner.textContent = t("openLinkFailed") + safeUrl;
          });
        });
      }

      var followupBtnEl = byId("btn-followup");
      if (followupBtnEl) {
        followupBtnEl.addEventListener("click", function () {
          if (!bridgeReady || !currentModel) return;
          var summaryText = buildSelectionSummary();
          if (!summaryText) return;
          var promptPrefix = SHELL_CFG.surface === "invoice-review"
            ? "Review these selected Frihet invoices/drafts and prepare the next step (confirm before any write): "
            : SHELL_CFG.surface === "expense-review"
              ? "Review these selected Frihet expenses/duplicates before taking action (confirm before any write): "
              : SHELL_CFG.surface === "monthly-billing-review"
                ? "Prepare the selected Frihet monthly billing drafts after confirming series, tax/withholding, and period state: "
                : "Review these prioritized Frihet items and propose the next confirmed action: ";
          sendRpcRequest("ui/message", {
            role: "user",
            content: [{ type: "text", text: promptPrefix + summaryText }]
          }).then(function () {
            var banner = byId("status-banner");
            banner.removeAttribute("data-kind");
            banner.textContent = t("followupSent");
          }).catch(function () { showRpcBannerError(); });
        });
      }

      byId("btn-attach").addEventListener("click", function () {
        if (!bridgeReady || !currentModel) return;
        var summaryText = buildSelectionSummary();
        if (!summaryText) return;
        sendRpcRequest("ui/update-model-context", {
          content: [{ type: "text", text: summaryText }]
        }).then(function () {
          var banner = byId("status-banner");
          banner.removeAttribute("data-kind");
          banner.textContent = t("attached");
        }).catch(function () { showRpcBannerError(); });
      });

      window.addEventListener("message", function (event) {
        if (!window.parent || window.parent === window || event.source !== window.parent) return;
        var msg = event.data;
        if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;

        if (
          (typeof msg.id === "string" || typeof msg.id === "number")
          && typeof msg.method !== "string"
          && Object.prototype.hasOwnProperty.call(pendingRequests, String(msg.id))
        ) {
          var key = String(msg.id);
          var pending = pendingRequests[key];
          delete pendingRequests[key];
          if (msg.error) pending.reject(msg.error);
          else pending.resolve(msg.result);
          return;
        }

        if (msg.method === "ping" && msg.id !== undefined) {
          postToHost({ jsonrpc: "2.0", id: msg.id, result: {} });
          return;
        }
        if (msg.method === "ui/notifications/host-context-changed") {
          applyHostContext(msg.params);
          return;
        }
        if (msg.method === "ui/notifications/tool-input-partial" || msg.method === "ui/notifications/tool-input") {
          if (currentModel === null) {
            var sBanner = byId("status-banner");
            if (sBanner) {
              sBanner.setAttribute("data-recovery-state", "streaming");
              sBanner.removeAttribute("data-kind");
              var rawArgs = (msg.params && msg.params.arguments) || msg.params || {};
              var preview = "";
              try {
                preview = typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs);
              } catch (_e) { preview = ""; }
              if (preview.length > 96) preview = preview.slice(0, 95) + "\u2026";
              var tagText = msg.method === "ui/notifications/tool-input-partial" ? t("streamingPartial") : t("streamingInput");
              sBanner.innerHTML = '<span class="badge warn">' + escapeText(tagText) + '</span>' + (preview ? ' ' + escapeText(preview) : '');
              notifySize();
            }
          }
          return;
        }
        if (msg.method === "ui/notifications/tool-result") {
          handleToolCallResult(msg.params);
          return;
        }
        if (msg.method === "ui/notifications/tool-cancelled") {
          var banner = byId("status-banner");
          banner.setAttribute("data-kind", "warn");
          banner.textContent = t("cancelled");
          return;
        }
      });

      hydrateWidgetState();
      byId("status-banner").textContent = t("loading");
      updateActionButtons();

      if (typeof ResizeObserver === "function") {
        var ro = new ResizeObserver(function () { notifySize(); });
        ro.observe(document.body);
      }

      if (window.parent && window.parent !== window) {
        sendRpcRequest("ui/initialize", {
          protocolVersion: SHELL_CFG.protocolVersion,
          appInfo: { name: "frihet-" + SHELL_CFG.surface, version: "1.0.0" },
          appCapabilities: {}
        }).then(function (initResult) {
          bridgeReady = true;
          if (initResult && initResult.hostContext) applyHostContext(initResult.hostContext);
          postToHost({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
          updateActionButtons();
          notifySize();
        }).catch(function () {});
      }
    })();
  </script>
</body>
</html>
`.replace(/\n[ \t]+/gu, "\n").replace(/\n{2,}/gu, "\n");
}
