/**
 * Reproducible single-file HTML5 MCP App shell (SEP-1865, `text/html;profile=mcp-app`).
 *
 * Design & security invariants:
 * - Strict default-deny CSP (`default-src 'none'`; `connect-src 'none'`; zero external scripts/fetches).
 * - Zero secrets, API keys, tokens, or `node:*` imports.
 * - Theme support across system `color-scheme` (`@media (prefers-color-scheme: dark)`),
 *   host context theme toggles (`data-theme`), and sanitized `--*` CSS host variables.
 * - `@container` responsive table -> stacked mobile cards + coarse-pointer `>= 44px` tap targets.
 * - Full keyboard navigation (`/`, `x`, `ArrowUp`/`ArrowDown`, `Escape` focus restore), ARIA busy/live,
 *   persistent selection across filters/search/pagination/`widgetState`, and zero-write `postMessage` bridge.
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

  const darkVars = "--frihet-ink:#f2f2f0;--frihet-paper:#161615;--frihet-canvas:#0f0f0f;--frihet-sunk:#1c1c1a;--frihet-hover:#242422;--frihet-hairline:#262624;--frihet-border:#30302d;--frihet-text-2:#a3a39e;--frihet-text-3:#8e8e88;--frihet-danger:#ff6b57;--frihet-danger-text:#ff8370;--frihet-danger-tint:#2b1411";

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
:root{color-scheme:light dark;--frihet-ink:#171717;--frihet-paper:#ffffff;--frihet-canvas:#f6f6f4;--frihet-sunk:#f3f3f0;--frihet-hover:#e9e9e5;--frihet-hairline:#ecece8;--frihet-border:#e6e6e1;--frihet-text-2:#6a6a66;--frihet-text-3:#74746f;--frihet-danger:#c8321f;--frihet-danger-text:#b42a18;--frihet-danger-tint:#fdf2f0;--bg-canvas:var(--frihet-canvas);--bg-surface:var(--frihet-paper);--bg-subtle:var(--frihet-sunk);--bg-hover:var(--frihet-hover);--text-primary:var(--frihet-ink);--text-secondary:var(--frihet-text-2);--text-muted:var(--frihet-text-3);--border-hairline:var(--frihet-hairline);--border-strong:var(--frihet-ink);--badge-ok-bg:var(--frihet-sunk);--badge-ok-fg:var(--frihet-ink);--badge-warn-bg:var(--frihet-sunk);--badge-warn-fg:var(--frihet-text-2);--badge-bad-bg:var(--frihet-danger-tint);--badge-bad-fg:var(--frihet-danger-text);--badge-neutral-bg:var(--frihet-sunk);--badge-neutral-fg:var(--frihet-text-2);--focus-ring:var(--frihet-ink);--font-sans:"Inter",-apple-system,BlinkMacSystemFont,"Helvetica Neue",Helvetica,Arial,sans-serif;--font-mono:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;--radius-sm:4px;--radius-md:8px;--radius-lg:12px;--ease-frihet:cubic-bezier(0.22,1,0.36,1);--ease-out:cubic-bezier(0.23,1,0.32,1)}
@media (prefers-color-scheme: dark){:root:not([data-theme="light"]){${darkVars}}}
html[data-theme="dark"]{${darkVars}}
*,*::before,*::after{box-sizing:border-box}
html,body{overflow-x:clip}
body{margin:0;padding:16px;background:var(--bg-canvas);color:var(--text-primary);font-family:var(--font-sans);font-size:14px;line-height:1.5;-webkit-font-smoothing:antialiased}
.app-shell{max-width:960px;margin:0 auto;display:flex;flex-direction:column;gap:12px}
.app-header,.metric-card,.status-banner,.table-wrapper{background:var(--bg-surface);color:var(--text-primary);border:1px solid var(--border-hairline);border-radius:var(--radius-md)}
.detail-panel{background:var(--bg-surface);color:var(--text-primary);border:1px solid var(--border-strong);border-radius:var(--radius-lg);padding:12px 16px}
.detail-title-row{display:flex;align-items:center;gap:8px}
.scirc{flex-shrink:0;vertical-align:middle}
.badge{display:inline-flex;align-items:center;gap:6px;padding:3px 8px;border-radius:var(--radius-sm);font-size:11px;font-weight:600;white-space:nowrap;background:var(--badge-neutral-bg);color:var(--badge-neutral-fg);border:1px solid var(--border-hairline)}
.badge.ok{background:var(--badge-ok-bg);color:var(--badge-ok-fg)}
.badge.warn{background:var(--badge-warn-bg);color:var(--badge-warn-fg)}
.badge.bad{background:var(--badge-bad-bg);color:var(--badge-bad-fg);border-color:currentColor}
.empty-state{padding:28px 20px;text-align:center;display:flex;flex-direction:column;align-items:center;gap:8px}
.empty-title{margin:0;font-size:14px;font-weight:600;color:var(--text-primary)}
.app-header{padding:12px 16px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px}
.brand-row{display:flex;align-items:center;gap:12px;min-width:0}
.brand-mark{width:28px;height:28px;border-radius:50%;background:var(--border-strong);color:var(--bg-surface);display:inline-flex;align-items:center;justify-content:center;font-weight:700;font-size:13px;flex-shrink:0}
h1{margin:0;font-size:16px;font-weight:600;letter-spacing:-0.01em;text-wrap:balance}
.subtitle{margin:2px 0 0;font-size:12px;color:var(--text-secondary)}
.toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
button{font-family:inherit;font-size:12px;font-weight:500;border:1px solid var(--border-hairline);border-radius:var(--radius-sm);background:transparent;color:var(--text-primary);padding:8px 12px;cursor:pointer;transition:transform 140ms var(--ease-out),background-color 140ms var(--ease-out),border-color 140ms var(--ease-out)}
@media (hover:hover) and (pointer:fine){button:hover:not(:disabled):not(.primary):not(.filter-pill),.filter-pill:hover:not(:disabled):not([aria-pressed="true"]){background:var(--bg-hover);border-color:var(--border-strong);color:var(--frihet-ink)}button.primary:hover:not(:disabled),.filter-pill[aria-pressed="true"]:hover:not(:disabled){opacity:0.88}}
button:active:not(:disabled),.filter-pill:active:not(:disabled){transform:scale(0.985)}
button.primary{background:var(--border-strong);color:var(--bg-surface);border-color:var(--border-strong)}
button[data-busy="true"],.filter-pill[data-busy="true"]{opacity:0.65;cursor:wait}
button:disabled{opacity:0.45;cursor:not-allowed}
.search-input{font-family:inherit;font-size:12px;border:1px solid var(--border-hairline);border-radius:var(--radius-sm);background:var(--bg-surface);color:var(--text-primary);padding:6px 10px;min-width:140px}
.filter-bar,.selection-bar{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.filter-pill{font-size:11px;padding:4px 10px;border-radius:999px;border:1px solid var(--border-hairline);background:var(--bg-surface);color:var(--text-secondary)}
.filter-pill[aria-pressed="true"]{background:var(--border-strong);color:var(--bg-surface);border-color:var(--border-strong)}
.row-check-col{width:32px;text-align:center}
.row-check{width:15px;height:15px;accent-color:var(--border-strong);cursor:pointer;vertical-align:middle}
:focus-visible{outline:2px solid var(--focus-ring);outline-offset:2px}
.summary-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px}
.metric-card{padding:12px 16px}
.metric-label{font-size:12px;font-weight:500;color:var(--text-secondary);margin-bottom:4px}
.metric-value{font-size:18px;font-weight:600;font-variant-numeric:tabular-nums}
.metric-note{font-size:11px;color:var(--text-secondary);margin-top:2px}
.status-banner{padding:12px 16px;font-size:13px}
.status-banner[data-kind="bad"]{background:var(--badge-bad-bg);color:var(--badge-bad-fg);border-color:currentColor}
.status-banner[data-kind="warn"]{background:var(--badge-warn-bg);color:var(--badge-warn-fg);border-color:currentColor}
.status-banner[data-busy="true"]{opacity:0.85}
.table-wrapper{container-type:inline-size;container-name:frihet-table;overflow:auto}
table{width:100%;border-collapse:collapse;text-align:left;font-variant-numeric:tabular-nums}
thead th{position:sticky;top:0;background:var(--bg-subtle);color:var(--text-secondary);font-size:12px;font-weight:600;padding:8px 12px;border-bottom:1px solid var(--border-hairline);white-space:nowrap}
tbody tr{border-bottom:1px solid var(--border-hairline);cursor:pointer}
tbody tr:last-child{border-bottom:none}
tbody tr:hover,tbody tr[aria-selected="true"]{background:var(--bg-hover)}
tbody td{padding:8px 12px;vertical-align:top;font-size:13px}
.num{text-align:right;font-family:var(--font-sans);font-variant-numeric:tabular-nums;white-space:nowrap}
.detail-header{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:12px}
.detail-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px 12px;margin-bottom:12px}
.detail-kv-label{font-size:11px;color:var(--text-secondary)}
.detail-kv-value{font-size:13px;font-weight:500;word-break:break-word}
.provenance-footer{display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;font-size:11px;color:var(--text-secondary);padding:4px 2px}
@container frihet-table (max-width: 599px) {table,thead,tbody,tr,th,td{display:block;width:100%}thead{display:none}tbody tr{padding:8px 12px;border-bottom:1px solid var(--border-hairline)}tbody td{display:flex;justify-content:space-between;gap:12px;padding:4px 0;text-align:right}tbody td::before{content:attr(data-label);font-weight:600;color:var(--text-secondary);text-align:left}.num{text-align:right}}
@media (max-width:640px){body{padding:10px}.app-header{padding:10px 12px;flex-direction:column;align-items:stretch}.toolbar{width:100%}.search-input{flex:1 1 100%;min-width:0}.summary-grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}.detail-header{flex-direction:column;align-items:stretch}}
@media (pointer:coarse){button,.filter-pill{min-height:44px;padding:10px 14px}.search-input{min-height:44px;font-size:16px}.row-check-col{min-width:44px;width:44px}.row-check{width:22px;height:22px;position:relative}.row-check::after{content:"";position:absolute;inset:-11px}}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{transition-duration:0.01ms!important;animation-duration:0.01ms!important}button:active:not(:disabled),.filter-pill:active:not(:disabled){transform:none}}
</style>
</head>
<body>
<main class="app-shell" aria-busy="true">
<header class="app-header">
<div class="brand-row">
<span class="brand-mark" aria-hidden="true">F</span>
<div><h1 id="surface-title">${pageTitle}</h1><p class="subtitle" id="surface-subtitle"></p></div>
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
<div class="selection-bar"><span id="selection-chip" class="badge" hidden></span><button type="button" id="btn-clear-selection" hidden></button></div>
<div id="status-banner" class="status-banner" role="status" aria-live="polite"></div>
<div id="table-region" class="table-wrapper" tabindex="0" role="region" aria-labelledby="surface-title"></div>
<section id="detail-region" class="detail-panel" hidden aria-live="polite"></section>
<nav class="toolbar" aria-label="Pagination"><button type="button" id="btn-prev" disabled></button><span id="page-indicator" class="subtitle"></span><button type="button" id="btn-next" disabled></button></nav>
<footer class="provenance-footer" id="provenance-footer"></footer>
</main>
<script>
(function(){
"use strict";
var CFG=${embeddedConfig};
var loc=CFG.initialLocale,curM=null,selI=-1,chkR=Object.create(null),stF="",clF="",srQ="",rpcN=1,pendingRequests=Object.create(null),brOk=false,lastTr=null,lastId="",gen=0,selId,curK="",seen=Object.create(null),cx=0;
var D_KEYS=["invoiceId","transactionId","expenseId","itemId"],INV_ST=["","draft","sent","partial","overdue","paid","cancelled"];
var COPY={
es:{ld:"Esperando datos autorizados de Frihet…",rf:"Actualizar",at:"Adjuntar al contexto",pv:"Anterior",nx:"Siguiente",cl:"Cerrar detalle",nr:"No hay registros que coincidan con el filtro actual.",ro:"Vista de solo lectura · ninguna acción ejecuta escrituras automáticamente.",dt:"MODO DEMO (fixtures sintéticos)",lt:"API LIVE AUTORIZADA",st:"DATOS DESACTUALIZADOS",ft:"ESTADO FRESCO",cn:"Consulta cancelada por el usuario o el cliente.",ad:"Selección adjuntada al contexto de la conversación (solo lectura).",fb:"Preparar en chat",fs:"Solicitud enviada al chat para revisión antes de confirmar.",re:"No se pudo completar la petición al servidor MCP.",fa:"Todas",fd:"Borrador",fn:"Enviada",fP:"Pago parcial",fo:"Vencida",fp:"Cobrada",fc:"Anulada",fD:"Posibles duplicados",fR:"Sin justificante",sr:"Seleccionar fila",sa:"Seleccionar página",oa:"Abrir en Frihet",ol:"El cliente no permite abrir enlaces externos. URL segura: ",sp:"Buscar…",sP:"Recibiendo entrada…",sI:"Entrada lista",sc:"en la selección",nh:"sin mostrar",cs:"Limpiar selección",rs:"Restablecer filtros",fT:"Sin resultados con los filtros actuales",fB:"Prueba a limpiar la búsqueda o restablecer los filtros activos.",wT:"No hay registros en este espacio de trabajo",wB:"Cuando existan datos autorizados aparecerán aquí en modo de solo lectura."},
en:{ld:"Waiting for authorized Frihet data…",rf:"Refresh",at:"Attach to context",pv:"Previous",nx:"Next",cl:"Close detail",nr:"No records match the current filter.",ro:"Read-only review surface · rendering and navigation perform zero writes.",dt:"DEMO MODE (synthetic fixtures)",lt:"AUTHORIZED LIVE API",st:"STALE SNAPSHOT",ft:"FRESH STATE",cn:"Tool call cancelled by client or operator.",ad:"Selection attached to conversation context (read-only).",fb:"Prepare in chat",fs:"Follow-up prompt sent to chat for explicit confirmation.",re:"Unable to complete the MCP server request.",fa:"All",fd:"Draft",fn:"Sent",fP:"Partial",fo:"Overdue",fp:"Paid",fc:"Cancelled",fD:"Possible duplicates",fR:"Without receipt",sr:"Select row",sa:"Select page",oa:"Open in Frihet",ol:"Host declined opening external link. Safe URL: ",sp:"Search…",sP:"Streaming input…",sI:"Input ready",sc:"selected",nh:"not shown",cs:"Clear selection",rs:"Reset filters",fT:"No results match the current filters",fB:"Try clearing the search or resetting the active filters.",wT:"No records in this workspace yet",wB:"Authorized records will appear here in read-only mode once available."},
sv:{ld:"Väntar på auktoriserad data från Frihet…",rf:"Uppdatera",at:"Bifoga till kontext",pv:"Föregående",nx:"Nästa",cl:"Stäng detalj",nr:"Inga poster matchar aktuellt filter.",ro:"Skrivskyddad vy · visning och navigering utför inga ändringar.",dt:"DEMOLÄGE (syntetiska data)",lt:"AUKTORISERAT LIVE-API",st:"INAKTUELL ÖGONBLICKSBILD",ft:"AKTUELL STATUS",cn:"Verktygsanrop avbrutet av användare eller klient.",ad:"Urval bifogat i konversationskontexten (skrivskyddat).",fb:"Förbered i chatt",fs:"Uppföljningsfråga skickad till chatten för bekräftelse.",re:"Det gick inte att slutföra anropet till MCP-servern.",fa:"Alla",fd:"Utkast",fn:"Skickad",fP:"Delbetald",fo:"Förfallen",fp:"Betald",fc:"Makulerad",fD:"Möjliga dubbletter",fR:"Utan kvitto",sr:"Välj rad",sa:"Välj sida",oa:"Öppna i Frihet",ol:"Klienten nekade extern länk. Säker URL: ",sp:"Sök…",sP:"Strömmar indata…",sI:"Indata klar",sc:"i urvalet",nh:"visas ej",cs:"Rensa urval",rs:"Återställ filter",fT:"Inga resultat matchar aktuella filter",fB:"Försök rensa sökningen eller återställa aktiva filter.",wT:"Inga poster i arbetsytan ännu",wB:"Auktoriserade poster visas här i skrivskyddat läge när de finns."},
"pt-BR":{rf:"Atualizar",at:"Anexar ao contexto",fb:"Preparar no chat",pv:"Anterior",nx:"Próxima",fd:"Rascunho",fn:"Enviada",fP:"Parcial",fo:"Vencida",fp:"Paga",fc:"Anulada"},
fr:{rf:"Actualiser",at:"Joindre au contexte",fb:"Préparer dans le chat",pv:"Précédent",nx:"Suivant",fd:"Brouillon",fn:"Envoyée",fP:"Partiel",fo:"En retard",fp:"Payée",fc:"Annulée"},
de:{rf:"Aktualisieren",at:"Zum Kontext hinzufügen",fb:"Im Chat vorbereiten",pv:"Zurück",nx:"Weiter",fd:"Entwurf",fn:"Gesendet",fP:"Teilbezahlt",fo:"Überfällig",fp:"Bezahlt",fc:"Storniert"},
it:{rf:"Aggiorna",at:"Allega al contesto",fb:"Prepara in chat",pv:"Precedente",nx:"Successivo",fd:"Bozza",fn:"Inviata",fP:"Parziale",fo:"Scaduta",fp:"Pagata",fc:"Annullata"},
nb:{rf:"Oppdater",at:"Legg ved kontekst",fb:"Forbered i chat",pv:"Forrige",nx:"Neste",fd:"Utkast",fn:"Sendt",fP:"Delbetalt",fo:"Forfalt",fp:"Betalt",fc:"Annullert"},
da:{rf:"Opdater",at:"Vedhæft til kontekst",fb:"Forbered i chat",pv:"Forrige",nx:"Næste",fd:"Kladde",fn:"Sendt",fP:"Delvist",fo:"Forfalden",fp:"Betalt",fc:"Annulleret"},
fi:{rf:"Päivitä",at:"Liitä kontekstiin",fb:"Valmistele chatissa",pv:"Edellinen",nx:"Seuraava",fd:"Luonnos",fn:"Lähetetty",fP:"Osittain",fo:"Erääntynyt",fp:"Maksettu",fc:"Peruutettu"},
nl:{rf:"Vernieuwen",at:"Aan context toevoegen",fb:"In chat voorbereiden",pv:"Vorige",nx:"Volgende",fd:"Concept",fn:"Verzonden",fP:"Deels",fo:"Vervallen",fp:"Betaald",fc:"Geannuleerd"},
tr:{rf:"Yenile",at:"Bağlama ekle",fb:"Sohbette hazırla",pv:"Önceki",nx:"Sonraki",fd:"Taslak",fn:"Gönderildi",fP:"Kısmi",fo:"Gecikmiş",fp:"Ödendi",fc:"\\u0130ptal"},
pl:{rf:"Odśwież",at:"Dołącz do kontekstu",fb:"Przygotuj na czacie",pv:"Poprzednia",nx:"Następna",fd:"Szkic",fn:"Wysłana",fP:"Częściowo",fo:"Zaległa",fp:"Opłacona",fc:"Anulowana"},
ro:{rf:"Actualizează",at:"Atașează la context",fb:"Pregătește în chat",pv:"Înapoi",nx:"Înainte",fd:"Ciornă",fn:"Trimisă",fP:"Parțial",fo:"Restantă",fp:"Plătită",fc:"Anulată"},
el:{rf:"Ανανέωση",at:"Προσθήκη στο πλαίσιο",fb:"Προετοιμασία στη συνομιλία",pv:"Προηγούμενη",nx:"Επόμενη",fd:"Πρόχειρο",fn:"Απεσταλμένο",fP:"Μερική",fo:"Ληξιπρόθεσμο",fp:"Εξοφλημένο",fc:"Ακυρωμένο"},
hu:{rf:"Frissítés",at:"Csatolás kontextushoz",fb:"Előkészítés chaten",pv:"Előző",nx:"Következő",fd:"Piszkozat",fn:"Elküldve",fP:"Részben",fo:"Lejárt",fp:"Fizetve",fc:"Sztornózva"},
ja:{rf:"更新",at:"コンテキストに添付",fb:"チャットで準備",pv:"前へ",nx:"次へ",fd:"下書き",fn:"送信済み",fP:"一部入金",fo:"期限切れ",fp:"入金済み",fc:"取消済み"}
};
function G(id){return document.getElementById(id);}function T(k){return(COPY[loc]&&COPY[loc][k])||(loc==="es"?COPY.es[k]:COPY.en[k])||COPY.es[k]||k;}function escapeText(v){return String(v==null?"":v).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;");}var E=escapeText;function on(el,ev,fn){if(el&&typeof el.addEventListener==="function")el.addEventListener(ev,fn);}function sa(el,k,v){if(el&&typeof el.setAttribute==="function")el.setAttribute(k,v);}function ra(el,k){if(el&&typeof el.removeAttribute==="function")el.removeAttribute(k);}
function sb(el,busy){
  var b=G("status-banner"),m=document.querySelector("main");
  if(busy){sa(el,"aria-busy","true");sa(el,"data-busy","true");sa(b,"aria-busy","true");sa(b,"data-busy","true");sa(m,"aria-busy","true");}
  else{ra(el,"aria-busy");ra(el,"data-busy");ra(b,"aria-busy");ra(b,"data-busy");if(curM)sa(m,"aria-busy","false");}
}
function sn(kind,txt,state){
  var b=G("status-banner");if(!b)return;
  if(state)sa(b,"data-recovery-state",state);
  if(kind)sa(b,"data-kind",kind);else ra(b,"data-kind");
  b.textContent=txt;
}
function postHost(p){if(window.parent&&window.parent!==window)window.parent.postMessage(p,"*");}
function rpc(m,p){
  var id="app_"+String(rpcN++);
  return new Promise(function(res,rej){pendingRequests[id]={resolve:res,reject:rej};postHost({jsonrpc:"2.0",id:id,method:m,params:p||{}});});
}
function rErr(msg){sn("bad",msg||T("re"));}
function onRes(res){
  if(!res||typeof res!=="object"||(res.isError===true&&!res.structuredContent)){rErr();return;}
  var p=res.structuredContent||res;
  if(p&&typeof p==="object"&&typeof p.surface==="string")rVM(p);
  else if(res.isError===true||(p&&(p.error||p.isError)))rErr();
}
function bArgs(extra,strip){
  var base={};
  if(curM&&curM.query&&typeof curM.query==="object"){
    var ks=Object.keys(curM.query);
    for(var i=0;i < ks.length;i++){
      var k=ks[i],v=curM.query[k];
      if(strip&&D_KEYS.indexOf(k)!==-1)continue;
      if(v!==undefined&&v!==null&&v!=="")base[k]=v;
    }
  }
  var m=Object.assign(base,extra||{});
  if(m.status===""||m.status===undefined)delete m.status;
  return m;
}
function vArgs(strip,extra){
  var lim=(curM&&curM.pagination&&curM.pagination.limit)||10,a=Object.assign({locale:loc,limit:lim},extra||{});
  if(CFG.surface!=="today-summary"&&CFG.surface!=="monthly-billing-review"&&a.offset===undefined)a.offset=(curM&&curM.pagination&&curM.pagination.offset)||0;
  if(CFG.surface==="monthly-billing-review"&&curM&&curM.query&&curM.query.targetMonth)a.targetMonth=curM.query.targetMonth;
  if(CFG.surface==="invoice-review"&&a.status===undefined&&stF)a.status=stF;
  return bArgs(a,strip);
}
function cTool(args,el){
  var g=++gen;sb(el,true);
  return rpc("tools/call",{name:CFG.toolName,arguments:args}).then(function(r){if(g===gen)onRes(r);}).catch(function(){g===gen&&rErr();}).finally(function(){sb(el,false);});
}
function sy(m,R){
var d=m.data||{},p=m.pagination||{},K=JSON.stringify([m.query,p.offset,p.limit]),v=Object.create(null);
if(selI>=0)selI=R.map(function(r){return r&&r.id;}).indexOf(selId);
curK=K;
if(m.error)return;
(d.rows||[]).forEach(function(r){if(r)v[r.id]=r;});
Object.keys(chkR).forEach(function(k){if(v[k]){chkR[k]=rLbl(v[k]);if(!d.detail||!seen[k])seen[k]=K;}else if(seen[k]===K)delete chkR[k];});
}
function ck(id,r){chkR[id]=rLbl(r);seen[id]=curK;}
function hCtx(ctx){
  if(!ctx||typeof ctx!=="object")return;
  if(ctx.theme==="dark"||ctx.theme==="light")sa(document.documentElement,"data-theme",ctx.theme);
  if(ctx.styles&&ctx.styles.variables&&typeof ctx.styles.variables==="object"){
    var es=Object.entries(ctx.styles.variables);
    for(var i=0;i < es.length;i++){
      var k=es[i][0],v=es[i][1];
      if(/^--[a-z0-9-]{2,64}$/i.test(k)&&typeof v==="string"&&/^[#(),.%a-zA-Z0-9\\s\\/-]{1,80}$/.test(v))document.documentElement.style.setProperty(k,v);
    }
  }
}
function nSz(){
  var r=document.documentElement;
  postHost({jsonrpc:"2.0",method:"ui/notifications/size-changed",params:{width:Math.ceil(r.scrollWidth),height:Math.ceil(document.body.scrollHeight+16)}});
}
function bCls(st){
  var s=String(st||"").toLowerCase();
  if(["paid","matched","reconciled","fresh","deductible","yes","sí","ja","low","baja","låg","original","ready","ready_to_draft","consistent","open"].indexOf(s)!==-1)return "badge ok";
  if(["overdue","expired","denied","error","high","alta","hög","blocked_period","closed"].indexOf(s)!==-1||s.indexOf("dup")!==-1)return "badge bad";
  if(["partial","sent","pending","stale","unmatched","medium","media","medel","ocr","none","sin adjunto","saknas","already_billed","requires_user_choice","requires_user_rate","varies_requires_user_choice"].indexOf(s)!==-1)return "badge warn";
  return "badge";
}
function stLbl(st){
  var s=String(st||"").toLowerCase();
  if(s==="draft")return T("fd");
  if(s==="sent")return T("fn");
  if(s==="partial")return T("fP");
  if(s==="overdue")return T("fo");
  if(s==="paid")return T("fp");
  if(s==="cancelled"||s==="canceled")return T("fc");
  return String(st==null?"":st);
}
function sCirc(st,sz,ratio){
var s=String(st||"").toLowerCase(),w=sz||14,body="",shp="unknown",prop="",c0='<circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" stroke-width="1.';
if(s==="draft"||s==="borrador"||s==="utkast"){shp="dashed";body=c0+'5" stroke-dasharray="2.4 2.2"/>';}
else if(s==="partial"||s==="pago parcial"||s==="delbetald"){
if(typeof ratio==="number"&&isFinite(ratio)&&ratio>0&&ratio < 1){shp="part";var r=Math.max(0.05,Math.min(0.95,ratio)),ang=r*2*Math.PI,px=(8+7*Math.sin(ang)).toFixed(3),py=(8-7*Math.cos(ang)).toFixed(3),lg=r>0.5?1:0;body=c0+'6" opacity="0.25"/><path d="M8 1A7 7 0 '+lg+' 1 '+px+' '+py+'" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>';}
else{shp="part-unknown";body=c0+'5" opacity="0.28"/><circle cx="8" cy="8" r="4.2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-dasharray="2.2 2.2"/>';}
}else if(["sent","enviada","enviadas","skickad","skickade","pending","medium","media","medel"].indexOf(s)!==-1){shp="half";body=c0+'5"/><path d="M8 3.4a4.6 4.6 0 0 1 0 9.2z" fill="currentColor"/>';}
else if(["overdue","vencida","vencidas","förfallen","förfallna","expired","denied","error","high","alta","hög","blocked_period"].indexOf(s)!==-1||s.indexOf("dup")!==-1){shp="dot";body=c0+'6"/><circle cx="8" cy="8" r="2.4" fill="currentColor"/>';}
else if(["paid","cobrada","cobradas","betald","betalda","matched","reconciled","fresh","deductible","ready","ready_to_draft","consistent","yes","sí","ja","original"].indexOf(s)!==-1){shp="full";body='<circle cx="8" cy="8" r="7.85" fill="currentColor"/>';}
else if(s==="cancelled"||s==="canceled"||s==="anulada"||s==="makulerad"||s==="closed"){shp="slash";prop=' data-proposal="cancelled-slash"';body=c0+'5"/><line x1="3.1" y1="12.9" x2="12.9" y2="3.1" stroke="currentColor" stroke-width="1.5"/>';}
else{body=c0+'5"/>';}
return '<svg class="scirc" viewBox="0 0 16 16" width="'+w+'" height="'+w+'" data-shape="'+shp+'"'+prop+' aria-hidden="true">'+body+'</svg>';
}
function rBdg(raw,ratio,sz){
  var lbl=stLbl(raw),cls=bCls(raw)+" st";
  return '<span class="'+cls+'" role="img" aria-label="'+E(lbl)+'" data-status-raw="'+E(String(raw||""))+'">'+sCirc(raw,sz||14,ratio)+'<span>'+E(lbl)+'</span></span>';
}
function okLoc(l){return Boolean(l&&(CFG.supportedLocales?CFG.supportedLocales.indexOf(l)!==-1:(l==="es"||l==="en"||l==="sv")));}
function okUrl(u){if(typeof u!=="string")return "";var i=u.indexOf("//app.frihet.io/");return(i===0||(i===6&&u.slice(0,6)==="https:"))?u:"";}
function cIds(){return Object.keys(chkR).filter(function(id){return Boolean(chkR[id]);});}
function cLbls(){var o={},ids=cIds();for(var i=0;i < ids.length;i++)o[ids[i]]=chkR[ids[i]];return o;}
function hydWS(){
  try{
    var o=window.openai,ws=o&&o.widgetState;if(!ws||typeof ws!=="object")return;
    var p=ws.privateContent&&typeof ws.privateContent==="object"?ws.privateContent:ws;
    if(typeof p.locale==="string"&&okLoc(p.locale)){loc=p.locale;document.documentElement.lang=loc;}
    if(typeof p.q==="string"){srQ=p.q;var sEl=G("search-input");if(sEl)sEl.value=srQ;}
    if(typeof p.statusFilter==="string")stF=p.statusFilter;
    if(typeof p.clientFilter==="string")clF=p.clientFilter;
    if(p.checkedLabels&&typeof p.checkedLabels==="object"){
      var lks=Object.keys(p.checkedLabels);
      for(var i=0;i < lks.length;i++){var k=lks[i];if(k&&typeof p.checkedLabels[k]==="string")chkR[k]=p.checkedLabels[k];}
    }
    if(Array.isArray(p.checkedIds)){
      for(var j=0;j < p.checkedIds.length;j++){var id=p.checkedIds[j];if(typeof id==="string"&&id&&!chkR[id])chkR[id]=id;}
    }
  }catch(_e){}
}
function perWS(){
  try{
    var o=window.openai;if(!o||typeof o.setWidgetState!=="function")return;
    o.setWidgetState({modelContent:bSum(),privateContent:{locale:loc,q:srQ,statusFilter:stF,clientFilter:clF,checkedIds:cIds(),checkedLabels:cLbls()}});
  }catch(_e){}
}
function cTxt(c){return(c&&typeof c==="object"&&"display" in c)?String(c.display||""):(c==null?"":String(c));}
function rLbl(r){
  var id=r&&typeof r.id==="string"?r.id:"",c=(r&&r.cells)||{};
  return[cTxt(c.number)||cTxt(c.source)||id,cTxt(c.client)||cTxt(c.vendor)||cTxt(c.title)||cTxt(c.description),cTxt(c.status)||cTxt(c.priority)||cTxt(c.readiness),cTxt(c.total)||cTxt(c.amount)].filter(Boolean).join(" · ");
}
function fRows(rows){
if(!Array.isArray(rows))return[];
var out=rows;
if(CFG.surface==="today-summary"&&clF)out=out.filter(function(r){return r&&r.category===clF;});
else if(CFG.surface==="monthly-billing-review"&&clF)out=out.filter(function(r){return r&&r.sourceKind===clF;});
else if(CFG.surface==="expense-review"&&clF==="duplicates")out=out.filter(function(r){return Boolean(r&&r.duplicateCandidateOf);});
else if(CFG.surface==="expense-review"&&clF==="no_receipt")out=out.filter(function(r){return r&&r.receiptProvenance==="not_recorded";});
var q=String(srQ||"").trim().toLowerCase();
if(q){
out=out.filter(function(r){
if(!r)return false;
if(typeof r.id==="string"&&r.id.toLowerCase().indexOf(q)!==-1)return true;
var c=r.cells||{},ks=Object.keys(c);
for(var k=0;k < ks.length;k++)if(cTxt(c[ks[k]]).toLowerCase().indexOf(q)!==-1)return true;
return false;
});
}
return out;
}
function rCards(cards){
var box=G("summary-cards");
if(!Array.isArray(cards)||cards.length===0){box.innerHTML="";return;}
box.innerHTML=cards.map(function(c){return '<div class="metric-card"><div class="metric-label">'+E(c.label)+'</div><div class="metric-value">'+E(c.value)+'</div>'+(c.note?'<div class="metric-note">'+E(c.note)+'</div>':'')+'</div>';}).join("");
}
function rFocus(){if(lastTr&&lastTr.isConnected!==false&&typeof lastTr.focus==="function")lastTr.focus();}
function cDet(restore){
var p=G("detail-region"),open=p&&!p.hidden;
selI=-1;rDet(null);uBtns();
if(open&&restore)rFocus();
nSz();
}
function rDet(detail){
var p=G("detail-region");
if(!detail){p.hidden=true;p.innerHTML="";return;}
p.hidden=false;
var rHtml=Array.isArray(detail.fields)?detail.fields.map(function(f){return '<div><div class="detail-kv-label">'+E(f.label)+'</div><div class="detail-kv-value">'+E(f.value)+'</div></div>';}).join(""):"";
var iHtml="";
if(Array.isArray(detail.items)&&detail.items.length>0){
var cols=Array.isArray(detail.itemColumns)&&detail.itemColumns.length>0?detail.itemColumns:[
{key:"description",label:loc==="es"?"Concepto":loc==="sv"?"Beskrivning":"Description"},
{key:"quantity",label:loc==="es"?"Cant.":loc==="sv"?"Antal":"Qty",numeric:true},
{key:"unitPrice",label:loc==="es"?"Precio":loc==="sv"?"À-pris":"Unit price",numeric:true}
];
var hd=cols.map(function(c){return '<th scope="col"'+(c.numeric?' class="num"':'')+'>'+E(c.label)+'</th>';}).join("");
var bd=detail.items.map(function(it){
return '<tr>'+cols.map(function(c){
var v=it&&typeof it==="object"?it[c.key]:"",cls=c.numeric?' class="num"':'',inn=c.badge?'<span class="'+bCls(v)+'">'+E(v)+'</span>':E(v);
return '<td'+cls+' data-label="'+E(c.label)+'">'+inn+'</td>';
}).join("")+'</tr>';
}).join("");
iHtml='<table><thead><tr>'+hd+'</tr></thead><tbody>'+bd+'</tbody></table>';
}
var stCirc=detail.status?rBdg(detail.status,detail.paidRatio,16):"";
p.innerHTML='<div class="detail-header"><div><div class="detail-title-row">'+stCirc+'<h2 style="margin:0;font-size:15px;">'+E(detail.heading)+'</h2></div>'+(detail.subheading?'<p class="subtitle">'+E(detail.subheading)+'</p>':'')+'</div><button type="button" id="btn-close-detail">'+E(T("cl"))+'</button></div><div class="detail-grid">'+rHtml+'</div>'+iHtml;
on(G("btn-close-detail"),"click",function(){cDet(true);});
}
function rFlt(){
var bar=G("filter-bar");if(!bar)return;
if(CFG.surface==="invoice-review"){
bar.hidden=false;
var lbl={"":T("fa"),draft:T("fd"),sent:T("fn"),partial:T("fP"),overdue:T("fo"),paid:T("fp"),cancelled:T("fc")};
bar.innerHTML=INV_ST.map(function(st){return '<button type="button" class="filter-pill" data-status="'+E(st)+'" aria-pressed="'+(stF===st?"true":"false")+'">'+E(lbl[st]||st)+'</button>';}).join("");
var bs=bar.querySelectorAll(".filter-pill");
for(var i=0;i < bs.length;i++)(function(b){on(b,"click",function(){
var nxt=b.getAttribute("data-status")||"";stF=nxt;selI=-1;rFlt();uBtns();perWS();
if(brOk)cTool(vArgs(true,{status:nxt,offset:0}),b);
});})(bs[i]);
return;
}
if(CFG.surface==="today-summary"||CFG.surface==="expense-review"||CFG.surface==="monthly-billing-review"){
var rows=(curM&&curM.data&&curM.data.rows)||[],pills=[{key:"",label:T("fa")}];
if(CFG.surface==="today-summary"){
var sC=Object.create(null);
for(var c=0;c < rows.length;c++){var cat=rows[c]&&rows[c].category;if(typeof cat==="string"&&cat&&!sC[cat]){sC[cat]=true;pills.push({key:cat,label:cat.replace(/_/g," ")});}}
}else if(CFG.surface==="monthly-billing-review"){
var sS=Object.create(null);
for(var s=0;s < rows.length;s++){var sk=rows[s]&&rows[s].sourceKind;if(typeof sk==="string"&&sk&&!sS[sk]){sS[sk]=true;pills.push({key:sk,label:(rows[s].cells&&rows[s].cells.source)||sk.replace(/_/g," ")});}}
}else{pills.push({key:"duplicates",label:T("fD")},{key:"no_receipt",label:T("fR")});}
if(pills.length<=1){bar.hidden=true;bar.innerHTML="";return;}
bar.hidden=false;
bar.innerHTML=pills.map(function(sp){return '<button type="button" class="filter-pill" data-client-filter="'+E(sp.key)+'" aria-pressed="'+(clF===sp.key?"true":"false")+'">'+E(sp.label)+'</button>';}).join("");
var lbs=bar.querySelectorAll(".filter-pill");
for(var j=0;j < lbs.length;j++)(function(b){on(b,"click",function(){clF=b.getAttribute("data-client-filter")||"";selI=-1;perWS();if(curM)rVM(curM);});})(lbs[j]);
return;
}
bar.hidden=true;bar.innerHTML="";
}
function rUrl(){
  if(!curM||!curM.data)return "";
  var rows=fRows(curM.data.rows||[]),sel=selI>=0&&selI < rows.length?rows[selI]:null;
  if(sel&&sel.appUrl){var u1=okUrl(sel.appUrl);if(u1)return u1;}
  if(curM.data.detail&&curM.data.detail.appUrl){var u2=okUrl(curM.data.detail.appUrl);if(u2)return u2;}
  if(cIds().length>0)for(var i=0;i < rows.length;i++)if(rows[i]&&rows[i].id&&chkR[rows[i].id]&&rows[i].appUrl){var u3=okUrl(rows[i].appUrl);if(u3)return u3;}
  return okUrl(curM.data.appUrl);
}
function uBtns(){
  var sIn=G("search-input"),bRef=G("btn-refresh"),bOpen=G("btn-open-app"),bFol=G("btn-followup"),bAtt=G("btn-attach"),bPrev=G("btn-prev"),bNext=G("btn-next"),chip=G("selection-chip"),bClr=G("btn-clear-selection");
  if(sIn)sIn.placeholder=T("sp");
  bRef.textContent=T("rf");
  var cnt=cIds().length,hid=cnt,rows=fRows((curM&&curM.data&&curM.data.rows)||[]);
  rows.forEach(function(r){if(r&&chkR[r.id])hid--;});
  if(chip){chip.hidden=cnt===0;chip.textContent=cnt>0?cnt+" "+T("sc")+(hid?" · "+hid+" "+T("nh"):""):"";}
  if(bClr){bClr.hidden=cnt===0;bClr.textContent=T("cs");}
  if(bOpen){bOpen.textContent=T("oa");bOpen.hidden=bOpen.disabled=!(brOk&&Boolean(rUrl()));}
  if(bFol)bFol.textContent=cnt>0?T("fb")+" ("+cnt+")":T("fb");
  bAtt.textContent=cnt>0?T("at")+" ("+cnt+")":T("at");
  bPrev.textContent=T("pv");bNext.textContent=T("nx");
  var hasSel=selI>=0&&selI < rows.length;
  var canAct=Boolean(brOk&&(cnt>0||hasSel||(curM&&curM.data&&curM.data.detail)));
  if(bFol)bFol.disabled=!canAct;
  bAtt.disabled=!canAct;
  if(curM&&curM.pagination){
    var p=curM.pagination;
    bPrev.disabled=!(brOk&&p.offset>0);bNext.disabled=!(brOk&&p.hasMore);
    G("page-indicator").textContent=p.returned+" / "+p.total+" (offset "+p.offset+")";
  }
}
function sRow(idx,remote){
  var rows=fRows((curM&&curM.data&&curM.data.rows)||[]);if(idx < 0||idx>=rows.length)return;
  selI=idx;selId=rows[idx].id;
  var trs=document.querySelectorAll("#table-region tbody tr");
  for(var i=0;i < trs.length;i++)sa(trs[i],"aria-selected",i===idx?"true":"false");
  if(trs[idx]){lastTr=trs[idx];lastId=rows[idx].id||"";}
  var r=rows[idx],dArgs=r.detailArgs||null;
  if(!dArgs&&CFG.detailParam&&r.id){dArgs={};dArgs[CFG.detailParam]=r.id;}
  uBtns();
  if(remote&&brOk&&dArgs)cTool(bArgs(Object.assign({locale:loc},dArgs),true),trs[idx]);
}
function rstFlt(btn){
  clF="";srQ="";var sIn=G("search-input");if(sIn)sIn.value="";
  var hadSt=Boolean(stF);stF="";selI=-1;perWS();
  if(hadSt&&brOk)cTool(vArgs(true,{status:"",offset:0}),btn);
  else if(curM)rVM(curM);
}
function rVM(model){
  if(!model||typeof model!=="object")return;
  var hadM=Boolean(curM),isNew=model!==curM;curM=model;
  if(model.locale&&okLoc(model.locale))loc=model.locale;
  document.documentElement.lang=loc;
  sa(document.querySelector("main"),"aria-busy","false");
  var defT=loc==="es"?CFG.titleEs:loc==="sv"?(CFG.titleSv||CFG.titleEn):CFG.titleEn;
  G("surface-title").textContent=model.title||defT;
  G("surface-subtitle").textContent=model.subtitle||"";
  var rs=typeof model.state==="string"?model.state:"ready";
  if(model.error&&typeof model.error==="object")sn(model.state==="stale"?"warn":"bad",[model.error.message,model.error.remediation].filter(Boolean).join(" ")||T("re"),rs);
  else if(typeof model.error==="string"||model.isError===true)sn("bad",T("re"),rs);
  else if(model.provenance&&model.provenance.freshness==="stale")sn("warn",T("st")+" · "+T("ro"),"stale");
  else if(model.state==="empty")sn("",T("nr"),rs);
  else sn("",T("ro"),rs);
  if(isNew&&(hadM||(model.query&&typeof model.query.status==="string")))stF=(model.query&&typeof model.query.status==="string")?model.query.status:"";
  rFlt();
  var data=model.data||{};
  rCards(Array.isArray(data.cards)?data.cards:[]);
  var cols=Array.isArray(data.columns)?data.columns:[],rows=fRows(Array.isArray(data.rows)?data.rows:[]),reg=G("table-region");
  sy(model,rows);
  if(rows.length===0){
    if(model.error)reg.innerHTML="";
    else if(stF||clF||String(srQ||"").trim()){
      reg.innerHTML='<div class="empty-state"><p class="empty-title">'+E(T("fT"))+'</p><p class="subtitle">'+E(T("fB"))+'</p><button type="button" id="btn-reset-filters" class="primary">'+E(T("rs"))+'</button></div>';
      var rb=G("btn-reset-filters");on(rb,"click",function(){rstFlt(rb);});
    }else{
      reg.innerHTML='<div class="empty-state empty-workspace"><p class="empty-title">'+E(T("wT"))+'</p><p class="subtitle">'+E(T("wB"))+'</p></div>';
    }
  }else if(cols.length===0){reg.innerHTML="";}
  else{
    var th='<th scope="col" class="row-check-col"><input type="checkbox" class="row-check" id="check-all-rows" aria-label="'+E(T("sa"))+'" /></th>'+cols.map(function(c){return '<th scope="col"'+(c.numeric?' class="num"':'')+'>'+E(c.label)+'</th>';}).join("");
    var bd=rows.map(function(r,idx){
      var rId=r&&typeof r.id==="string"?r.id:"";
      
      var cc='<td class="row-check-col"><input type="checkbox" class="row-check" data-check-index="'+idx+'"'+(rId&&chkR[rId]?" checked":"")+' aria-label="'+E(T("sr"))+' '+E(rId||String(idx+1))+'" /></td>';
      var prRatio=(r&&typeof r.paidRatio==="number"&&isFinite(r.paidRatio))?r.paidRatio:((r&&r.total&&r.total.kind==="value"&&r.total.amount>0&&r.paidAmount&&r.paidAmount.kind==="value"&&r.paidAmount.amount>0&&r.paidAmount.amount < r.total.amount)?(r.paidAmount.amount/r.total.amount):null);
      var cs=cols.map(function(c){
        var cell=r.cells&&r.cells[c.key],txt=cell&&typeof cell==="object"&&"display" in cell?cell.display:cell,cls=c.numeric?' class="num"':'',inn=c.badge?rBdg(txt,prRatio,14):E(txt);
        return '<td'+cls+' data-label="'+E(c.label)+'">'+inn+'</td>';
      }).join("");
      return '<tr tabindex="0" data-index="'+idx+'" aria-selected="'+(idx===selI?"true":"false")+'">'+cc+cs+'</tr>';
    }).join("");
    reg.innerHTML='<table><thead><tr>'+th+'</tr></thead><tbody>'+bd+'</tbody></table>';
    var chkAll=G("check-all-rows"),boxes=reg.querySelectorAll("input.row-check[data-check-index]");
    function syncAll(){
      if(!chkAll||boxes.length===0)return;
      var n=0;for(var k=0;k < boxes.length;k++)if(boxes[k].checked)n++;
      chkAll.checked=n===boxes.length;chkAll.indeterminate=n>0&&n < boxes.length;
    }
    function togBox(bx,rIdx,fv){
      if(!bx)return;
      bx.checked=typeof fv==="boolean"?fv:!bx.checked;
      var r=rows[rIdx],rId=r&&typeof r.id==="string"?r.id:"";
      if(rId){if(bx.checked)ck(rId,r);else delete chkR[rId];}
      syncAll();uBtns();perWS();
    }
    syncAll();
    on(chkAll,"click",function(ev){ev.stopPropagation();});
    on(chkAll,"change",function(){
      for(var k=0;k < rows.length;k++){var r=rows[k],id=r&&typeof r.id==="string"?r.id:"";if(id){if(chkAll.checked)ck(id,r);else delete chkR[id];}}
for(var m=0;m < boxes.length;m++)boxes[m].checked=chkAll.checked;
syncAll();uBtns();perWS();
});
for(var ci=0;ci < boxes.length;ci++)(function(bx){
on(bx,"click",function(ev){ev.stopPropagation();});
on(bx,"keydown",function(ev){if(ev&&typeof ev.stopPropagation==="function")ev.stopPropagation();});
on(bx,"change",function(){togBox(bx,Number(bx.getAttribute("data-check-index")),Boolean(bx.checked));});
})(boxes[ci]);
var trs=reg.querySelectorAll("tbody tr");
for(var i=0;i < trs.length;i++)(function(tr,idx){
if(lastId&&rows[idx]&&rows[idx].id===lastId)lastTr=tr;
on(tr,"focus",function(){lastTr=tr;lastId=(rows[idx]&&rows[idx].id)||"";});
on(tr,"click",function(){sRow(idx,true);});
on(tr,"keydown",function(ev){
if(ev.target&&(ev.target.tagName==="INPUT"||(ev.target.classList&&ev.target.classList.contains("row-check"))))return;
if(ev.key==="ArrowDown"&&idx+1 < trs.length){ev.preventDefault();trs[idx+1].focus();sRow(idx+1,false);}
else if(ev.key==="ArrowUp"&&idx>0){ev.preventDefault();trs[idx-1].focus();sRow(idx-1,false);}
else if(ev.key==="Enter"||ev.key===" "){ev.preventDefault();sRow(idx,true);}
else if(ev.key==="x"||ev.key==="X"){ev.preventDefault();if(typeof ev.stopPropagation==="function")ev.stopPropagation();togBox(boxes[idx],idx);}
else if(ev.key==="Escape"){if(typeof ev.stopPropagation==="function")ev.stopPropagation();cDet(true);}
});
})(trs[i],i);
}
rDet(data.detail?data.detail:null);
var ft=G("provenance-footer");
if(model.provenance){
var pv=model.provenance;
ft.innerHTML='<span>'+E(pv.source==="demo_fixture"?T("dt"):T("lt"))+' · '+E((pv.tools||[]).join(", "))+'</span><span>'+E((pv.freshness==="stale"?T("st"):T("ft"))+" · "+pv.fetchedAt)+'</span>';
}
uBtns();nSz();
}
function isEd(el){if(!el||!el.tagName)return false;var tg=String(el.tagName).toUpperCase();return tg==="INPUT"||tg==="TEXTAREA"||tg==="SELECT"||Boolean(el.isContentEditable);}
on(window,"keydown",function(ev){
  if(!ev)return;
  var tg=ev.target||document.activeElement;
  if(ev.key==="Escape"){var dp=G("detail-region");if(dp&&!dp.hidden)cDet(true);return;}
  if(ev.ctrlKey||ev.metaKey||ev.altKey||isEd(tg))return;
  if(ev.key==="/"){if(typeof ev.preventDefault==="function")ev.preventDefault();var sEl=G("search-input");if(sEl&&typeof sEl.focus==="function")sEl.focus();}
  else if(ev.key==="x"||ev.key==="X"){
    var rEl=tg&&tg.getAttribute&&tg.getAttribute("data-index")!==null?tg:(document.activeElement&&document.activeElement.getAttribute&&document.activeElement.getAttribute("data-index")!==null?document.activeElement:null);
    if(rEl){
      var idx=Number(rEl.getAttribute("data-index")),reg=G("table-region"),bxs=reg?reg.querySelectorAll("input.row-check[data-check-index]"):[];
      if(bxs[idx]&&typeof bxs[idx].dispatch==="function"){bxs[idx].checked=!bxs[idx].checked;bxs[idx].dispatch("change");}
      else if(bxs[idx]){
        if(typeof ev.preventDefault==="function")ev.preventDefault();
        bxs[idx].checked=!bxs[idx].checked;
        var rows=fRows((curM&&curM.data&&curM.data.rows)||[]),r=rows[idx],id=r&&typeof r.id==="string"?r.id:"";
        if(id){if(bxs[idx].checked)ck(id,r);else delete chkR[id];}
        uBtns();perWS();
      }
    }
  }
});
var srEl=G("search-input");
on(srEl,"input",function(){srQ=typeof srEl.value==="string"?srEl.value:"";selI=-1;if(curM)rVM(curM);perWS();});
on(G("btn-clear-selection"),"click",function(){
  chkR=Object.create(null);
  var reg=G("table-region"),bxs=reg?reg.querySelectorAll("input.row-check[data-check-index]"):[];
  for(var i=0;i < bxs.length;i++)bxs[i].checked=false;
  var ab=G("check-all-rows");if(ab){ab.checked=false;ab.indeterminate=false;}
  uBtns();perWS();
});
on(G("btn-locale"),"click",function(){
  var btn=G("btn-locale");loc=loc==="es"?"en":loc==="en"?"sv":"es";perWS();
  if(brOk)cTool(vArgs(false),btn);else if(curM)rVM(curM);
});
on(G("btn-refresh"),"click",function(){if(brOk)cTool(vArgs(false),G("btn-refresh"));});
on(G("btn-prev"),"click",function(){
  if(!brOk||!curM||!curM.pagination)return;
  cTool(bArgs({locale:loc,offset:Math.max(0,curM.pagination.offset-curM.pagination.limit),limit:curM.pagination.limit},true),G("btn-prev"));
});
on(G("btn-next"),"click",function(){
  if(!brOk||!curM||!curM.pagination||!curM.pagination.hasMore)return;
  cTool(bArgs({locale:loc,offset:curM.pagination.offset+curM.pagination.limit,limit:curM.pagination.limit},true),G("btn-next"));
});
function bSum(){
  var ids=cIds().filter(function(i){return seen[i];}),rows=fRows((curM&&curM.data&&curM.data.rows)||[]),sel=selI>=0&&selI < rows.length?rows[selI]:null,det=curM&&curM.data&&curM.data.detail;
  if(ids.length>0)return "Selected "+ids.length+" record(s) on "+CFG.surface+" (read-only): "+ids.map(function(id){return chkR[id];}).join("; ");
  if(det)return "Selected record: "+det.heading+" (surface="+CFG.surface+", read-only)";
  if(sel)return "Selected row id="+sel.id+" (surface="+CFG.surface+", read-only)";
  return "";
}
on(G("btn-open-app"),"click",function(){
  var btn=G("btn-open-app");if(!brOk||!curM)return;
  var url=rUrl();if(!url)return;
  sb(btn,true);
  rpc("ui/open-link",{url:url}).catch(function(){sn("warn",T("ol")+url);}).finally(function(){sb(btn,false);});
});
on(G("btn-followup"),"click",function(){
  var btn=G("btn-followup");if(!brOk||!curM)return;
  var txt=bSum();if(!txt)return;
  var pf=CFG.surface==="invoice-review"?"Review these selected Frihet invoices/drafts and prepare the next step (confirm before any write): ":CFG.surface==="expense-review"?"Review these selected Frihet expenses/duplicates before taking action (confirm before any write): ":CFG.surface==="monthly-billing-review"?"Prepare the selected Frihet monthly billing drafts after confirming series, tax/withholding, and period state: ":"Review these prioritized Frihet items and propose the next confirmed action: ";
  sb(btn,true);
  rpc("ui/message",{role:"user",content:[{type:"text",text:pf+txt}]}).then(function(){sn("",T("fs"));}).catch(function(){rErr();}).finally(function(){sb(btn,false);});
});
on(G("btn-attach"),"click",function(){
  var btn=G("btn-attach");if(!brOk||!curM)return;
  var txt=bSum();if(!txt)return;
  sb(btn,true);
  rpc("ui/update-model-context",{content:[{type:"text",text:txt}]}).then(function(){sn("",T("ad"));}).catch(function(){rErr();}).finally(function(){sb(btn,false);});
});
on(window,"message",function(event){
  if(!window.parent||window.parent === window || event.source !== window.parent)return;
  var msg=event.data;if(!msg||typeof msg!=="object"||msg.jsonrpc!=="2.0")return;
  if((typeof msg.id==="string"||typeof msg.id==="number")&&typeof msg.method!=="string"&&Object.prototype.hasOwnProperty.call(pendingRequests,String(msg.id))){
    var k=String(msg.id),pend=pendingRequests[k];delete pendingRequests[k];
    if(msg.error)pend.reject(msg.error);else pend.resolve(msg.result);
    return;
  }
  if(msg.method==="ping"&&msg.id!==undefined){postHost({jsonrpc:"2.0",id:msg.id,result:{}});return;}
  if(msg.method==="ui/notifications/host-context-changed"){hCtx(msg.params);return;}
  if(msg.method==="ui/notifications/tool-input-partial"||msg.method==="ui/notifications/tool-input"){
    if(msg.method==="ui/notifications/tool-input"){gen++;cx=0;}
    if(curM===null){
      var b=G("status-banner");
      if(b){
        sa(b,"data-recovery-state","streaming");ra(b,"data-kind");
        var raw=(msg.params&&msg.params.arguments)||msg.params||{},pv="";
        try{pv=typeof raw==="string"?raw:JSON.stringify(raw);}catch(_e){pv="";}
        if(pv.length>96)pv=pv.slice(0,95)+"\u2026";
        b.innerHTML='<span class="badge warn">'+E(msg.method==="ui/notifications/tool-input-partial"?T("sP"):T("sI"))+'</span>'+(pv?' '+E(pv):'');
        nSz();
      }
    }
    return;
  }
  if(msg.method==="ui/notifications/tool-result"){if(!cx){gen++;onRes(msg.params);}return;}
  if(msg.method==="ui/notifications/tool-cancelled"){gen++;cx=1;sn("warn",T("cn"));return;}
});
hydWS();
G("status-banner").textContent=T("ld");
rFlt();
uBtns();
if(typeof ResizeObserver==="function"){var ro=new ResizeObserver(function(){nSz();});ro.observe(document.body);}
if(window.parent&&window.parent!==window){
  rpc("ui/initialize",{protocolVersion:CFG.protocolVersion,appInfo:{name:"frihet-"+CFG.surface,version:"1.0.0"},appCapabilities:{}}).then(function(ir){
    brOk=true;if(ir&&ir.hostContext)hCtx(ir.hostContext);
    postHost({jsonrpc:"2.0",method:"ui/notifications/initialized",params:{}});
    uBtns();nSz();
  }).catch(function(){});
}
})();
</script>
</body>
</html>
`.replace(/\n[ \t]+/gu, "\n").replace(/\n{2,}/gu, "\n");
}
