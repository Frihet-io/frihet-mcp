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

function isNonNegativeFiniteAmountOrAbsent(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function resolveFallbackWithholdingStatus(
  rawIrpfRate: number | null,
  rawIrpfAmount: number | null,
  isPartial: boolean,
): FiscalWithholdingStatus {
  if ((rawIrpfRate !== null && rawIrpfRate > 0) || (rawIrpfAmount !== null && rawIrpfAmount > 0)) {
    return "applied";
  }
  return rawIrpfRate === 0 && !isPartial ? "none" : "unknown";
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
  const rawSurchargeAmount = finiteNumberOrNull(doc.surchargeAmount);
  const isPartial = options.isPartialProjection === true;

  const hasUnsupportedModifiers =
    doc.pricesIncludeTax === true ||
    doc.deductLineDiscountAmounts === true ||
    (Array.isArray(doc.compoundTaxes) && doc.compoundTaxes.length > 0) ||
    (doc.prepayment !== undefined && doc.prepayment !== null && doc.prepayment !== 0) ||
    !isFiniteRateInRange(doc.discountRate, 0, 100) ||
    !isFiniteRateInRange(doc.taxRate, 0, 100) ||
    !isFiniteRateInRange(doc.irpfRate ?? doc.withholdingRate, 0, 100) ||
    !isFiniteRateInRange(doc.equivalenceSurchargeRate, 0, 100) ||
    !isNonNegativeFiniteAmountOrAbsent(doc.irpfAmount ?? doc.irpfRetained) ||
    !isNonNegativeFiniteAmountOrAbsent(doc.surchargeAmount);

  const rawItems = Array.isArray(doc.items) ? doc.items : [];
  if (rawItems.length === 0 || hasUnsupportedModifiers) {
    const subtotalStored = finiteNumberOrNull(doc.subtotal);
    const indirectStored = finiteNumberOrNull(doc.taxAmount);
    const withholdingStatus = resolveFallbackWithholdingStatus(rawIrpfRate, rawIrpfAmount, isPartial);

    return {
      currency,
      subtotal: subtotalStored,
      discountAmount: null,
      indirectTaxRate: rawTaxRate,
      indirectTaxAmount: indirectStored,
      surchargeRate: rawSurchargeRate,
      surchargeAmount: rawSurchargeAmount,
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
        surchargeAmount: rawSurchargeAmount,
        withholdingStatus: resolveFallbackWithholdingStatus(rawIrpfRate, rawIrpfAmount, isPartial),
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

  const contradictoryIrpf = rawIrpfRate === 0 && rawIrpfAmount !== null && rawIrpfAmount > 0;
  const contradictorySurcharge = rawSurchargeRate === 0 && rawSurchargeAmount !== null && rawSurchargeAmount > 0;

  const rateComputedIrpf = roundCurrency(subtotal * (docIrpfRate / 100));
  const irpfAmount =
    rawIrpfRate === null && rawIrpfAmount !== null && rawIrpfAmount > 0
      ? rawIrpfAmount
      : rateComputedIrpf;
  const rateComputedSurcharge = roundCurrency(subtotal * (docSurchargeRate / 100));
  const surchargeAmount =
    rawSurchargeRate === null && rawSurchargeAmount !== null && rawSurchargeAmount > 0
      ? rawSurchargeAmount
      : rateComputedSurcharge;
  const computedNet = roundCurrency(subtotal + totalTax + surchargeAmount - irpfAmount);
  const uniformTaxRate = itemRatesUsed.size === 1 ? [...itemRatesUsed][0]! : rawTaxRate;

  const hasPositiveIrpf = docIrpfRate > 0 || (rawIrpfAmount !== null && rawIrpfAmount > 0);
  if (storedTotal !== null) {
    const matchesComputed =
      !contradictoryIrpf && !contradictorySurcharge && Math.abs(storedTotal - computedNet) <= 0.01;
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
      surchargeRate: rawSurchargeRate ?? (surchargeAmount > 0 ? null : 0),
      surchargeAmount,
      withholdingStatus,
      irpfRate: hasPositiveIrpf ? (rawIrpfRate ?? null) : (matchesComputed ? docIrpfRate : rawIrpfRate),
      irpfAmount: rawIrpfAmount ?? (hasPositiveIrpf || matchesComputed ? irpfAmount : null),
      netTotal: storedTotal,
      unpaidBalanceDeterminable: false,
      provenance: matchesComputed ? "stored_and_verified" : "stored_field",
    };
  }

  if (contradictoryIrpf || contradictorySurcharge) {
    return {
      currency,
      subtotal,
      discountAmount: totalDiscount,
      indirectTaxRate: uniformTaxRate,
      indirectTaxAmount: totalTax,
      surchargeRate: rawSurchargeRate,
      surchargeAmount: rawSurchargeAmount,
      withholdingStatus: hasPositiveIrpf ? "applied" : "unknown",
      irpfRate: rawIrpfRate,
      irpfAmount: rawIrpfAmount,
      netTotal: null,
      unpaidBalanceDeterminable: false,
      provenance: "unavailable",
    };
  }

  const withholdingStatus: FiscalWithholdingStatus = hasPositiveIrpf
    ? "applied"
    : isPartial
      ? "unknown"
      : "none";

  // Nothing confirms a derived total, so every stored amount must agree with the lines and rates: within 0.01 once both
  // are rounded to cents, the tolerance that Frihet's spreadsheet import applies to totals, tax and withholding.
  const differs = (stored: number | null, computed: number): boolean =>
    stored !== null && Math.abs(roundCurrency(stored - computed)) > 0.01;
  const storedSubtotal = finiteNumberOrNull(doc.subtotal);
  const storedAmountDisagrees =
    (rawIrpfRate !== null && differs(rawIrpfAmount, rateComputedIrpf)) ||
    (rawSurchargeRate !== null && differs(rawSurchargeAmount, rateComputedSurcharge)) ||
    // The API names the stored tax `tax`; some records use `taxAmount` or `totalTax`.
    [doc.taxAmount, doc.tax, doc.totalTax].some((stored) => differs(finiteNumberOrNull(stored), totalTax)) ||
    // The subtotal can be stored before or after the document discount.
    (differs(storedSubtotal, subtotal) && differs(storedSubtotal, subtotalBeforeDiscount));
  if (storedAmountDisagrees) {
    // Only the total is withheld. Tax and subtotal stay as the lines and rates give them; a stored withholding or
    // surcharge amount is shown as stored. A known withholding stays known, so the monthly plan decides as before, and an
    // unknown one shows no rate or amount, as on the path below.
    return {
      currency,
      subtotal,
      discountAmount: totalDiscount,
      indirectTaxRate: uniformTaxRate,
      indirectTaxAmount: totalTax,
      surchargeRate: rawSurchargeRate ?? (surchargeAmount > 0 ? null : 0),
      surchargeAmount: rawSurchargeAmount ?? surchargeAmount,
      withholdingStatus,
      irpfRate: withholdingStatus === "unknown" ? null : rawIrpfRate ?? (hasPositiveIrpf ? null : docIrpfRate),
      irpfAmount: withholdingStatus === "unknown" ? null : rawIrpfAmount ?? (hasPositiveIrpf ? irpfAmount : 0),
      netTotal: null,
      unpaidBalanceDeterminable: false,
      provenance: "unavailable",
    };
  }

  // Fail closed when partial projection cannot establish withholding status and no stored total exists.
  const canPublishDerivedNet = withholdingStatus !== "unknown";

  return {
    currency,
    subtotal,
    discountAmount: totalDiscount,
    indirectTaxRate: uniformTaxRate,
    indirectTaxAmount: totalTax,
    surchargeRate: rawSurchargeRate ?? (surchargeAmount > 0 ? null : 0),
    surchargeAmount,
    withholdingStatus,
    irpfRate: hasPositiveIrpf ? (rawIrpfRate ?? null) : (canPublishDerivedNet ? docIrpfRate : null),
    irpfAmount: hasPositiveIrpf ? irpfAmount : (canPublishDerivedNet ? 0 : null),
    netTotal: canPublishDerivedNet ? computedNet : null,
    unpaidBalanceDeterminable: false,
    provenance: canPublishDerivedNet ? "derived_from_items" : "unavailable",
  };
}
