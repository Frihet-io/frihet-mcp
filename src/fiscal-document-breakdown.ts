/**
 * Canonical authoritative document fiscal breakdown (subtotal, indirect tax,
 * surcharge, IRPF withholding, and net total payable).
 *
 * Shared across OpenAI v6 (runtime truth), OpenAI v7 (closed `fiscalBreakdown`),
 * and MCP Apps (`invoice-review`) with zero `node:*` imports so Cloudflare Workers
 * compiles cleanly.
 *
 * Epistemic invariant: hidden or omitted withholding MUST NEVER silently collapse
 * to `0` when modifiers, partial projections, or incomplete fields prevent knowing
 * whether withholding applies.
 */

export type FiscalWithholdingStatus = "applied" | "none" | "unknown";

export type FiscalBreakdownProvenance =
  | "stored_and_verified"
  | "stored_field"
  | "derived_from_items"
  | "unavailable";

export interface AuthoritativeFiscalBreakdown {
  readonly currency: string;
  readonly subtotal: number | null;
  readonly discountAmount: number | null;
  readonly indirectTaxRate: number | null;
  readonly indirectTaxAmount: number | null;
  readonly surchargeRate: number | null;
  readonly surchargeAmount: number | null;
  readonly withholdingStatus: FiscalWithholdingStatus;
  readonly irpfRate: number | null;
  readonly irpfAmount: number | null;
  readonly netTotal: number | null;
  readonly unpaidBalanceDeterminable: false;
  readonly provenance: FiscalBreakdownProvenance;
}

function roundCurrency(value: number): number {
  return Math.round(value * 100) / 100;
}

function isFiniteRateInRange(value: unknown, min = 0, max = 100): boolean {
  if (value === undefined || value === null) return true;
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? roundCurrency(value) : null;
}

/**
 * Compute cent-accurate fiscal breakdown using Frihet ERP's canonical invoice engine rules.
 */
export function computeAuthoritativeDocumentBreakdown(
  doc: Record<string, unknown>,
  options: { readonly defaultCurrency?: string; readonly isPartialProjection?: boolean } = {},
): AuthoritativeFiscalBreakdown {
  const defaultCurrency = options.defaultCurrency ?? "EUR";
  const currency =
    typeof doc.currency === "string" && doc.currency.trim()
      ? doc.currency.trim().toUpperCase()
      : defaultCurrency.trim().toUpperCase();

  const storedTotal = finiteNumberOrNull(doc.total);
  const rawIrpfRate = finiteNumberOrNull(doc.irpfRate ?? doc.withholdingRate);
  const rawIrpfAmount = finiteNumberOrNull(doc.irpfAmount ?? doc.irpfRetained);
  const rawTaxRate = finiteNumberOrNull(doc.taxRate);
  const rawSurchargeRate = finiteNumberOrNull(doc.equivalenceSurchargeRate);
  const isPartial = options.isPartialProjection === true;

  const hasUnsupportedModifiers =
    doc.pricesIncludeTax === true ||
    doc.deductLineDiscountAmounts === true ||
    (Array.isArray(doc.compoundTaxes) && doc.compoundTaxes.length > 0) ||
    (doc.prepayment !== undefined && doc.prepayment !== null && doc.prepayment !== 0) ||
    !isFiniteRateInRange(doc.discountRate, 0, 100) ||
    !isFiniteRateInRange(doc.taxRate, 0, 100) ||
    !isFiniteRateInRange(rawIrpfRate, 0, 100) ||
    !isFiniteRateInRange(doc.equivalenceSurchargeRate, 0, 100);

  const rawItems = Array.isArray(doc.items) ? doc.items : [];
  if (rawItems.length === 0 || hasUnsupportedModifiers) {
    const subtotalStored = finiteNumberOrNull(doc.subtotal);
    const indirectStored = finiteNumberOrNull(doc.taxAmount);
    const surchargeStored = finiteNumberOrNull(doc.surchargeAmount);
    const withholdingStatus: FiscalWithholdingStatus =
      (rawIrpfRate !== null && rawIrpfRate > 0) || (rawIrpfAmount !== null && rawIrpfAmount > 0)
        ? "applied"
        : rawIrpfRate === 0 && !isPartial
          ? "none"
          : "unknown";

    return {
      currency,
      subtotal: subtotalStored,
      discountAmount: null,
      indirectTaxRate: rawTaxRate,
      indirectTaxAmount: indirectStored,
      surchargeRate: rawSurchargeRate,
      surchargeAmount: surchargeStored,
      withholdingStatus,
      irpfRate: rawIrpfRate,
      irpfAmount: rawIrpfAmount,
      netTotal: storedTotal,
      unpaidBalanceDeterminable: false,
      provenance: storedTotal !== null ? "stored_field" : "unavailable",
    };
  }

  const docTaxRate = rawTaxRate ?? 0;
  const docDiscountPct = finiteNumberOrNull(doc.discountRate) ?? 0;
  const docIrpfRate = rawIrpfRate ?? 0;
  const docSurchargeRate = rawSurchargeRate ?? 0;

  const baseByRate = new Map<number, number>();
  let subtotalBeforeDiscount = 0;
  let lineDiscountSum = 0;
  const itemRatesUsed = new Set<number>();

  for (const rawEntry of rawItems) {
    const item = rawEntry as Record<string, unknown> | null;
    if (
      !item ||
      typeof item !== "object" ||
      typeof item.quantity !== "number" ||
      !Number.isFinite(item.quantity) ||
      item.quantity < 0 ||
      typeof item.unitPrice !== "number" ||
      !Number.isFinite(item.unitPrice) ||
      item.unitPrice < 0 ||
      (item.discountAmount !== undefined && item.discountAmount !== null && item.discountAmount !== 0) ||
      !isFiniteRateInRange(item.discount, 0, 100) ||
      !isFiniteRateInRange(item.taxRate, 0, 100)
    ) {
      return {
        currency,
        subtotal: finiteNumberOrNull(doc.subtotal),
        discountAmount: null,
        indirectTaxRate: rawTaxRate,
        indirectTaxAmount: finiteNumberOrNull(doc.taxAmount),
        surchargeRate: rawSurchargeRate,
        surchargeAmount: finiteNumberOrNull(doc.surchargeAmount),
        withholdingStatus: rawIrpfRate !== null && rawIrpfRate > 0 ? "applied" : "unknown",
        irpfRate: rawIrpfRate,
        irpfAmount: rawIrpfAmount,
        netTotal: storedTotal,
        unpaidBalanceDeterminable: false,
        provenance: storedTotal !== null ? "stored_field" : "unavailable",
      };
    }

    const effectiveRate = typeof item.taxRate === "number" ? item.taxRate : docTaxRate;
    itemRatesUsed.add(effectiveRate);
    const lineDiscountPct = typeof item.discount === "number" ? item.discount : 0;
    const grossLine = roundCurrency(item.quantity * item.unitPrice);
    const effectiveUnitPrice = roundCurrency(item.unitPrice * (1 - lineDiscountPct / 100));
    const lineBase = roundCurrency(item.quantity * effectiveUnitPrice);
    if (lineDiscountPct > 0) {
      lineDiscountSum = roundCurrency(lineDiscountSum + roundCurrency(grossLine - lineBase));
    }

    subtotalBeforeDiscount = roundCurrency(subtotalBeforeDiscount + lineBase);
    baseByRate.set(effectiveRate, roundCurrency((baseByRate.get(effectiveRate) ?? 0) + lineBase));
  }

  const documentDiscount = roundCurrency(subtotalBeforeDiscount * (docDiscountPct / 100));
  const totalDiscount = roundCurrency(lineDiscountSum + documentDiscount);
  const subtotal = roundCurrency(subtotalBeforeDiscount - documentDiscount);

  if (docDiscountPct > 0 && subtotalBeforeDiscount > 0) {
    const rates = [...baseByRate.keys()].sort((a, b) => b - a);
    for (let i = 0; i < rates.length; i++) {
      const rate = rates[i]!;
      const originalBase = baseByRate.get(rate)!;
      if (i === rates.length - 1) {
        let otherGroupsTotal = 0;
        for (let j = 0; j < i; j++) {
          otherGroupsTotal = roundCurrency(otherGroupsTotal + baseByRate.get(rates[j]!)!);
        }
        baseByRate.set(rate, roundCurrency(subtotal - otherGroupsTotal));
      } else {
        const groupDiscount = roundCurrency(originalBase * (docDiscountPct / 100));
        baseByRate.set(rate, roundCurrency(originalBase - groupDiscount));
      }
    }
  }

  let totalTax = 0;
  for (const [rate, base] of [...baseByRate.entries()].sort((a, b) => b[0] - a[0])) {
    const tax = roundCurrency(base * (rate / 100));
    totalTax = roundCurrency(totalTax + tax);
  }

  const irpfAmount = roundCurrency(subtotal * (docIrpfRate / 100));
  const surchargeAmount = roundCurrency(subtotal * (docSurchargeRate / 100));
  const computedNet = roundCurrency(subtotal + totalTax + surchargeAmount - irpfAmount);
  const uniformTaxRate = itemRatesUsed.size === 1 ? [...itemRatesUsed][0]! : rawTaxRate;

  const hasPositiveIrpf = docIrpfRate > 0 || (rawIrpfAmount !== null && rawIrpfAmount > 0);
  if (storedTotal !== null) {
    const matchesComputed = Math.abs(storedTotal - computedNet) <= 0.01;
    const withholdingStatus: FiscalWithholdingStatus = hasPositiveIrpf
      ? "applied"
      : matchesComputed
        ? "none"
        : "unknown";
    return {
      currency,
      subtotal,
      discountAmount: totalDiscount,
      indirectTaxRate: uniformTaxRate,
      indirectTaxAmount: totalTax,
      surchargeRate: rawSurchargeRate ?? 0,
      surchargeAmount,
      withholdingStatus,
      irpfRate: hasPositiveIrpf ? (rawIrpfRate ?? null) : (matchesComputed ? docIrpfRate : rawIrpfRate),
      irpfAmount: rawIrpfAmount ?? (hasPositiveIrpf || matchesComputed ? irpfAmount : null),
      netTotal: storedTotal,
      unpaidBalanceDeterminable: false,
      provenance: matchesComputed ? "stored_and_verified" : "stored_field",
    };
  }

  const withholdingStatus: FiscalWithholdingStatus = hasPositiveIrpf
    ? "applied"
    : isPartial
      ? "unknown"
      : "none";

  return {
    currency,
    subtotal,
    discountAmount: totalDiscount,
    indirectTaxRate: uniformTaxRate,
    indirectTaxAmount: totalTax,
    surchargeRate: rawSurchargeRate ?? 0,
    surchargeAmount,
    withholdingStatus,
    irpfRate: hasPositiveIrpf ? docIrpfRate : (isPartial ? null : docIrpfRate),
    irpfAmount: hasPositiveIrpf ? irpfAmount : (isPartial ? null : 0),
    netTotal: computedNet,
    unpaidBalanceDeterminable: false,
    provenance: "derived_from_items",
  };
}
