/**
 * The API reads at most 500 records for a text search, or for one page of the products filtered by `isActive: true`, and
 * then filters them. When that limit cut the reading, it answers `truncated: true` (#409). The output schemas do not have
 * that field, so it stays inside the server: each profile that writes its own text adds this notice to it, and the output
 * boundary of server-composition.ts removes the field. With a cursor the reading can go on and the total is right; a text
 * search has no cursor. `matches` is the answer of search_clients, where the flag is about the invoices of the clients.
 */
export function partialScanNotice(answer: unknown): { en: string; es: string } | undefined {
  const page = (answer ?? {}) as { truncated?: unknown; nextCursor?: unknown; data?: unknown; matches?: unknown };
  if (page.truncated !== true) return undefined;
  if (Array.isArray(page.matches)) return {
    en: "PARTIAL RESULT: only the first 500 invoices were searched for the recent invoices of these clients, so recentInvoices can be incomplete or empty. Do not conclude that a client has no invoices. The field coverage is about the clients, not about their invoices.",
    es: "RESULTADO PARCIAL: las facturas recientes de estos clientes solo se buscaron en las primeras 500 facturas, así que recentInvoices puede estar incompleto o vacío. No concluyas que un cliente no tiene facturas. El campo coverage se refiere a los clientes, no a sus facturas.",
  };
  if (!Array.isArray(page.data)) return undefined;
  return page.nextCursor ? {
    en: "PARTIAL RESULT: this call read only the first 500 records from its position, so more results can exist even if this page is short or empty. To go on, repeat the call with 'after' set to nextCursor.",
    es: "RESULTADO PARCIAL: esta llamada solo leyó los primeros 500 registros desde su posición, así que puede haber más resultados aunque esta página sea corta o esté vacía. Para seguir, repite la llamada con 'after' igual a nextCursor.",
  } : {
    en: "PARTIAL RESULT: only the first 500 records were searched, so results can be missing and the total can be too low. Do not conclude that a record does not exist. To find the rest, add a filter of the tool that is not text, or list without the text search and read every page.",
    es: "RESULTADO PARCIAL: solo se buscó en los primeros 500 registros, así que pueden faltar resultados y el total puede ser demasiado bajo. No concluyas que un registro no existe. Para encontrar el resto, añade un filtro de la herramienta que no sea de texto, o lista sin la búsqueda de texto y lee todas las páginas.",
  };
}
