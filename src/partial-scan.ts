/**
 * A text search in the API stops at a limit of 500 records (read, or for clients matched), and so does one page of the
 * products filtered by `isActive: true`. When that limit cut the search, it answers `truncated: true` (#409). The output schemas do not have
 * that field, so it stays inside the server: each profile that writes its own text adds this notice to it, and the output
 * boundary of server-composition.ts removes the field. With a cursor the reading can go on and the total is right; a text
 * search has no cursor. `matches` is the answer of search_clients, where the flag is about the invoices of the clients.
 * `kind: "global_search"` is passed by the caller, never guessed from the fields of the answer, only for the answer of the
 * global search (global_search, and search_workspace_context in the OpenAI profile). That answer keeps the flag in its
 * schema, and there the flag also means that a type has more matches than were read, so neither the limit of 500 records
 * nor a repeat without the text is true of it.
 */
export function partialScanNotice(answer: unknown, kind?: "global_search"): { en: string; es: string } | undefined {
  const page = (answer ?? {}) as { truncated?: unknown; nextCursor?: unknown; data?: unknown; matches?: unknown };
  if (page.truncated !== true) return undefined;
  if (kind === "global_search") return {
    en: "PARTIAL RESULT: the API did not read every match of this search in at least one of the types searched, so results can be missing and the total can be too low. Do not conclude that a record does not exist. To find the rest, read the list tool of each type searched (list_invoices, list_expenses, list_vendors, list_clients or list_products) page by page, without a text search.",
    es: "RESULTADO PARCIAL: la API no leyó todas las coincidencias de esta búsqueda en al menos uno de los tipos buscados, así que pueden faltar resultados y el total puede ser demasiado bajo. No concluyas que un registro no existe. Para encontrar el resto, lee la herramienta de listado de cada tipo buscado (list_invoices, list_expenses, list_vendors, list_clients o list_products) página a página, sin búsqueda de texto.",
  };
  if (Array.isArray(page.matches)) return {
    en: "PARTIAL RESULT: only the first 500 invoices were searched for the recent invoices of these clients, so recentInvoices can be incomplete or empty. Do not conclude that a client has no invoices. The field coverage is about the clients, not about their invoices.",
    es: "RESULTADO PARCIAL: las facturas recientes de estos clientes solo se buscaron en las primeras 500 facturas, así que recentInvoices puede estar incompleto o vacío. No concluyas que un cliente no tiene facturas. El campo coverage se refiere a los clientes, no a sus facturas.",
  };
  if (!Array.isArray(page.data)) return undefined;
  return page.nextCursor ? {
    en: "PARTIAL RESULT: this call read only the first 500 records from its position, so more results can exist even if this page is short or empty. To go on, repeat the call with 'after' set to nextCursor.",
    es: "RESULTADO PARCIAL: esta llamada solo leyó los primeros 500 registros desde su posición, así que puede haber más resultados aunque esta página sea corta o esté vacía. Para seguir, repite la llamada con 'after' igual a nextCursor.",
  } : {
    en: "PARTIAL RESULT: the API stopped this search at its limit of 500 records, so results can be missing and the total can be too low. Do not conclude that a record does not exist. To find the rest, repeat the call without the text search and read every page.",
    es: "RESULTADO PARCIAL: la API detuvo esta búsqueda en su límite de 500 registros, así que pueden faltar resultados y el total puede ser demasiado bajo. No concluyas que un registro no existe. Para encontrar el resto, repite la llamada sin la búsqueda de texto y lee todas las páginas.",
  };
}
