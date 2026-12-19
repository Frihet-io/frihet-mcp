/**
 * The API returns these rows as the app stores them, with the app's own words ("completed", "Checked In", "matched").
 * The output schemas of the tools use other words and are frozen in the approved profiles, so a row is translated here.
 * Without this the SDK rejects the whole answer: one completed sale was enough to lose the list.
 *
 * A word that is changed or that the schema does not know is kept as it was in `storedStatus` (or `storedSeverity`).
 */
import type { PaginatedResponse } from "./types.js";

type Row = Record<string, unknown>;

const SALE_STATES: Row = { completed: "succeeded", pending_payment: "pending", capture_pending: "pending", void: "cancelled" };
const RESERVATION_STATES: Row = {
  Confirmed: "confirmed", "Checked In": "confirmed", Pending: "pending", Cancelled: "cancelled", "Checked Out": "completed",
};
const TRANSACTION_STATES: Row = { raw: "pending", recognized: "pending", matched: "posted", categorized: "posted" };
const ANOMALY_SEVERITIES: Row = { warning: "medium" };
const VERIFACTU_STATES: Row = { submitted: "pending", error: "failed" };

/** The stored words for a status of the tool, to filter by it. */
const storedStates = (states: Row, status: string): string[] => {
  const stored = Object.keys(states).filter((s) => states[s] === status);
  return stored.length > 0 ? stored : [status];
};
export const saleStates = (status: string) => storedStates(SALE_STATES, status);
export const reservationStates = (status: string) => storedStates(RESERVATION_STATES, status);

/** How the demo mode says that nothing was saved. */
const DEMO_MARKS = ["_demo", "_demoNotice"];

/** An optional field of the schemas is absent, never null. */
export const withoutEmpty = (row: Row): Row =>
  Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null && value !== undefined));

/** Refuses a status filter the API cannot apply, before any request: an empty list would read as "there are none". */
export function statusUnsupportedResult() {
  return {
    content: [{
      type: "text" as const,
      text:
        "Error: the API cannot filter by this status. No request was sent. Repeat the call without 'status' and read the state of each row. / " +
        "Error: la API no puede filtrar por este estado. No se envió ninguna petición. Repite la llamada sin 'status' y lee el estado de cada fila.",
    }],
    isError: true as const,
    _meta: { "io.frihet/statusUnsupported": true },
  };
}

/** Drops the empty fields and translates one word. */
function translate(row: Row, field: "status" | "severity", words: Row, known: readonly string[]): Row {
  const out = withoutEmpty(row);
  const stored = out[field];
  if (stored === undefined) return out;
  const word = typeof stored === "string" && Object.hasOwn(words, stored) ? words[stored] : stored;
  if (word === stored && known.includes(String(word))) return out;
  delete out[field];
  return { ...out, ...(known.includes(String(word)) ? { [field]: word } : {}), [field === "status" ? "storedStatus" : "storedSeverity"]: stored };
}

export const saleForTool = (row: Row): Row =>
  translate(row, "status", SALE_STATES, ["succeeded", "pending", "cancelled", "refunded", "partially_refunded"]);

export const transactionForTool = (row: Row): Row =>
  translate(row, "status", TRANSACTION_STATES, ["pending", "posted", "excluded"]);

export const anomalyForTool = (row: Row): Row =>
  translate(row, "severity", ANOMALY_SEVERITIES, ["low", "medium", "high", "critical"]);

/**
 * "rejected" and "halted" are left without `status`, because verifactu_resubmit is for "failed": the API refuses to send a
 * rejected record again unchanged, and the app halts a record whose cause has to be fixed first.
 */
export const verifactuForTool = (row: Row): Row => ({
  ...translate(row, "status", VERIFACTU_STATES, ["success", "pending", "failed", "accepted", "not_submitted"]),
  ...(row.sandbox === null ? { environment: "unknown" } : {}), // not "production": nothing recorded where it was sent
});

/** Only these fields: the stored row has private data of the guest (`guestId` can be a document number). */
export function reservationForTool(row: Row): Row {
  const r = translate(row, "status", RESERVATION_STATES, ["confirmed", "pending", "cancelled", "completed", "no_show"]);
  const guest = (r.guest ?? {}) as Row;
  const guestName = r.guestName ?? ([guest.name, guest.surname].filter(Boolean).join(" ") || undefined);
  return pick({
    ...r,
    guestName,
    propertyName: r.propertyName ?? (r.propertySnapshot as Row | undefined)?.name,
    guestCount: r.guestCount ?? r.guests,
    totalAmount: r.totalAmount ?? (typeof r.amountCents === "number" ? r.amountCents / 100 : undefined),
    nights: typeof r.nights === "number" && r.nights >= 1 ? r.nights : undefined,
  }, [
    "id", "propertyId", "propertyName", "guestName", "status", "storedStatus", "checkIn", "checkOut", "nights", "guestCount", "channel",
    "channelId", "totalAmount", "currency", "finance", "confirmationCode", "notes", "createdAt", "updatedAt", ...DEMO_MARKS,
  ]);
}

/** Only these fields: the stored row has private data of the owner and of the property. */
export function propertyForTool(row: Row): Row {
  return pick({
    ...row,
    address: typeof row.address === "string" ? pick({ street: row.address || undefined, city: row.city }, ["street", "city"]) : row.address,
    capacity: row.capacity ?? row.maxGuests,
    isActive: row.isActive ?? (typeof row.status === "string" ? row.status === "Active" : undefined),
  }, [
    "id", "name", "type", "address", "capacity", "bedrooms", "bathrooms", "ownerName", "licenseNumber", "isActive", "status", "createdAt", "updatedAt", ...DEMO_MARKS,
  ]);
}

const pick = (row: Row, fields: readonly string[]): Row =>
  withoutEmpty(Object.fromEntries(fields.map((f) => [f, row[f]])));

export const pageForTool = (page: PaginatedResponse<Row>, row: (r: Row) => Row): PaginatedResponse<Row> =>
  ({ ...page, data: page.data.map(row) });

/**
 * One page of a list filtered by a status that the app stores as several. Each stored status is read from the start, as
 * the API filters by one, and the rows are put in the order of the list.
 */
export async function pageOfStates(
  states: readonly string[],
  { limit, offset }: { limit?: number; offset?: number },
  list: (status: string, page: { limit?: number; offset?: number }) => Promise<PaginatedResponse<Row>>,
  order: { field: string; newestFirst: boolean },
): Promise<PaginatedResponse<Row>> {
  if (states.length === 1) return list(states[0]!, { limit, offset });
  const size = limit ?? 50, start = offset ?? 0; // 50: the default of the API
  const parts = await Promise.all(states.map(async (status) => {
    const rows: Row[] = [];
    let total = 0;
    do {
      const page = await list(status, { limit: 100, offset: rows.length });
      total = page.total;
      if (page.data.length === 0) break;
      rows.push(...page.data);
    } while (rows.length < Math.min(total, start + size));
    return { rows, total };
  }));
  const at = (row: Row) => String(row[order.field] ?? "");
  const rows = parts.flatMap((p) => p.rows).sort((a, b) => (at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0) * (order.newestFirst ? -1 : 1));
  return { data: rows.slice(start, start + size), total: parts.reduce((sum, p) => sum + p.total, 0), limit: size, offset: start };
}
