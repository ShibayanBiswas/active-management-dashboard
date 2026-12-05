import { legExpiryYmd, spotForExpiredSellPut } from "@/lib/engine/expiry-spots";
import { expiredIntrinsicMark, priceLeg, unwindMarkPrice } from "@/lib/engine/pricer";
import { bookPremiumFraction } from "@/lib/engine/product-premium";
import type {
  MasterEconomics,
  OptionTableRow,
  ProductMaster,
  UnwindInputs,
  UnwindResult,
  VolSurface,
} from "@/lib/types";
import {
  daysBetween,
  deskPricingSpot,
  parseISODate,
  roundDeskMoney,
  underlyingFromProductName,
} from "@/lib/utils";

/**
 * Implied annual rate that grows pv to fv over nperYears (zero-coupon). Null when there is no
 * rate: no time, or a start or end value at or below zero (a negative book quote). The desk shows "-".
 */
export function rateZeroCoupon(nperYears: number, pv: number, fv: number): number | null {
  if (!(nperYears > 0) || !(pv > 0) || !(fv > 0)) return null;
  return Math.pow(fv / pv, 1 / nperYears) - 1;
}

function flipSide(side: string): string {
  return side.trim().toLowerCase() === "buy" ? "Sell" : "Buy";
}

/** Unwind Buy is an outflow (−). Unwind Sell is an inflow (+). */
export function signedUnwindPrice(mark: number, unwindSide: string): number {
  const abs = Math.abs(mark);
  return unwindSide.trim().toLowerCase() === "sell" ? abs : -abs;
}

/** Expired option intrinsic at the settlement spot (lives in the pricer, which marks expired legs too). */
export { expiredIntrinsicMark };

/** Expired put intrinsic. Kept for the sell-put checks. */
export function expiredSellPutMark(spot: number, strike: number): number {
  return expiredIntrinsicMark(spot, strike, false);
}

/** Prices below this threshold are treated as blank in the options book. */
const PRICE_BLANK_EPS = 0.005;

/** Contingent Level when set; otherwise Initial Underlying Level; else 1 (guard). */
export function resolveContingentLevel(product: ProductMaster): number {
  if (product.contingentLevel > 0) return product.contingentLevel;
  if (product.initialNiftyLevel > 0) return product.initialNiftyLevel;
  return 1;
}

/**
 * Full unwind valuation — headline quote plus whole-book rupee economics.
 *
 * Whole-book rupee values:
 *   Amt with NBFC  = Mobilization × (1 − Σcosts) − TotalFundsForMargin
 *   Grown Value    = FV(prdDisc, inv/365, −AmtWithNBFC) + FV(marginFundingRate, inv/365, −TotalFundsForMargin)
 *   Prem Grown     = FV(premDisc, inv/365, −PremiumCredited)
 *   Premium Outflow= Σ Unwind Price × Required Quantity (whole issue, Main Master AC / AN)
 *   Unwind Value   = Grown + PremGrown + PremiumOutflow + Mobilization × residual margin
 *   Unwind Quote   = Unwind Value / TotalDebs
 *
 * The Options Book Premium Outflow Amount is the same price × the Unwind Quantity on the
 * typed holding. Only the whole-issue sum enters the whole-book Unwind Value.
 *
 * Headline percent quote:
 *   NBFC Grown %   = Grown Value / Mobilization
 *   PremOutflow%   = Σ ±Unwind Price × Spreads / COUNTIFS / ContingentLevel (Calculator L11)
 *   Pricer Unwind  = NBFCGrown% + PremGrown% + PremOutflow% + Margin×(Tenor−Inv)/Tenor
 *
 * Active Management only: each row also carries the spread-free mid (midPrice), which Expected
 * Difference reads, since nothing is unwound at maturity.
 */
export function computeUnwind(args: {
  product: ProductMaster;
  surface: VolSurface;
  inputs: UnwindInputs;
}): UnwindResult {
  const { product, surface, inputs } = args;
  const underlying =
    inputs.underlying === "Sensex" || inputs.underlying === "Nifty"
      ? inputs.underlying
      : underlyingFromProductName(product.productName, product.productCode);
  const spot = deskPricingSpot({ ...inputs, underlying }) ?? inputs.spot;
  const dens = inputs.debentures;
  // null or undefined: each leg takes its Bid Ask table spread in priceLeg.
  const bidAskSpread = inputs.bidAskSpread ?? null;
  const unwindDate = parseISODate(inputs.unwindDate);
  const allotment = parseISODate(product.allotmentDate);
  const face = product.faceValue;
  const tenor = product.tenorDays;
  // Unwind before allotment is not meaningful — clamp invested tenor at zero.
  const invested = Math.max(daysBetween(allotment, unwindDate), 0);
  const residual = Math.max(tenor - invested, 0);
  const growth = invested / 365;

  const totalDebs = product.mobilization / face;
  const costSum = product.inbuilt + product.tranCost + product.issuanceCost + product.marginCost;
  const amountWithNbfc = 1 - costSum;

  // Whole-book rupee economics
  const amtWithNbfcRs = product.mobilization * amountWithNbfc - product.totalFundsForMargin;
  const grownValueRs =
    amtWithNbfcRs * Math.pow(1 + product.prdDiscRate, growth) +
    product.totalFundsForMargin * Math.pow(1 + product.marginFundingRate, growth);
  const nbfcGrownValue = grownValueRs / product.mobilization;

  const premiumFraction = bookPremiumFraction(product);
  const premiumCreditedRs = premiumFraction * Math.max(product.mobilization, 0);
  const premGrownValueRs = premiumCreditedRs * Math.pow(1 + product.premDiscRate, growth);
  const premiumGrownValue = premGrownValueRs / product.mobilization;
  const premiumRate = product.premDiscRate;

  // Group counts for Calculator premium split (COUNTIFS on Options+Strike+Spreads)
  const groupKey = (o: string, k: number, s: number) => `${o}|${k}|${s}`;
  // Qty-driven books (Main Master) ignore blank / zero Required Quantity filler rows.
  // Without this, a zero-qty leg would still leak into Calculator premium via spreads.
  const qtyDriven = product.legs.some(
    (l) => l.reqQuantity != null && Number.isFinite(l.reqQuantity) && l.reqQuantity !== 0,
  );
  const liveLegs = qtyDriven
    ? product.legs.filter(
        (l) => l.reqQuantity != null && Number.isFinite(l.reqQuantity) && l.reqQuantity !== 0,
      )
    : product.legs;

  const groupCounts = new Map<string, number>();
  for (const leg of liveLegs) {
    const key = groupKey(String(leg.optionType), leg.strike, leg.spreads);
    groupCounts.set(key, (groupCounts.get(key) ?? 0) + 1);
  }

  const optionRows: OptionTableRow[] = [];
  let issueOutflowRs = 0;

  const awaitingDates = new Set<string>();

  for (const leg of liveLegs) {
    // Expired (expiry on or before the unwinding date): intrinsic at the close on that leg's own expiry.
    const expired = daysBetween(unwindDate, parseISODate(leg.expiry)) <= 0;
    const settlementSpot = expired
      ? spotForExpiredSellPut(legExpiryYmd(leg.expiry), spot, inputs.expirySpots)
      : null;
    const awaiting = expired && settlementSpot == null;
    if (awaiting) awaitingDates.add(legExpiryYmd(leg.expiry));
    const priced = priceLeg({
      leg,
      spot,
      valuationDate: unwindDate,
      surface,
      bidAskSpread,
      underlying,
      settlementSpot,
    });
    const mark = unwindMarkPrice(priced, String(leg.originalSide));

    const original = String(leg.originalSide);
    const unwind = flipSide(original);
    const reqQty = leg.reqQuantity ?? 0;
    // Spreads is a size; the side gives the sign. Some masters store it negative (Gearing
    // Accelerator 40's 20,625 Sell is −16 with Req. Quantity −9,696.97), which would flip the leg.
    const spreadsSize = Math.abs(leg.spreads);

    // Display quantity tracks Required Quantity on the Product Master, scaled to the
    // typed holding. Same strike / spreads / side therefore share one quantity across
    // expiries — the input book split of /4, not the old per-leg qtyDivisor path.
    // Whole-issue quantity for the whole-book economics: Required Quantity itself. Without one, the
    // master's own rule: |Spreads| × Mobilization ÷ Level, split across the spread group's expiries
    // (COUNTIFS on Options + Strike + Spreads). The holding's quantity scales from it.
    let issueQuantity: number;
    if (reqQty !== 0) {
      issueQuantity = reqQty;
    } else {
      const level = resolveContingentLevel(product);
      const count = groupCounts.get(groupKey(String(leg.optionType), leg.strike, leg.spreads)) ?? 1;
      const issueAbs = (spreadsSize * product.mobilization) / level / count;
      issueQuantity = original.toLowerCase() === "sell" ? -issueAbs : issueAbs;
    }
    const quantity = totalDebs > 0 ? issueQuantity * (dens / totalDebs) : 0;

    // Live: Unwind Buy → Pricer Buy Price, Unwind Sell → Pricer Sell Price.
    // Expired: the Pricer row is the intrinsic at the settlement close, the same for Unwind Buy and
    // Unwind Sell. Put is max(strike − spot, 0). Call is max(spot − strike, 0).
    // The sign is applied only in the cash: original Sell pays, original Buy receives.
    // Awaiting its close: priced 0, left out of every total, flagged on the row and the result.
    const intrinsic = expired && !awaiting ? priced.price : null;
    const bookMark = intrinsic ?? mark;
    const unwindPrice = awaiting ? 0 : intrinsic != null ? intrinsic : signedUnwindPrice(bookMark, unwind);
    // Row cash uses the Unwind Quantity on this row (the typed holding).
    const premiumOutflowRs = roundDeskMoney(bookMark * quantity);
    // Main Master AC = Unwind Price × Required Quantity. Its sum is the whole-book outflow.
    issueOutflowRs += roundDeskMoney(bookMark * issueQuantity);
    const masterPrice = leg.prdPrice ?? product.prdPrice;
    // Product Premium Amount stays on Required Quantity (Main Master / XLSM parity).
    const prdPremium = roundDeskMoney(masterPrice * -reqQty);
    const premiumPerSpread =
      Number.isFinite(masterPrice) && Math.abs(masterPrice) > PRICE_BLANK_EPS
        ? roundDeskMoney(Math.abs(masterPrice))
        : null;

    // Headline Current Premium Outflow: Calculator Current Price is the Main Master Unwind
    // Price (the bid or offer side, so Bid Ask Spread moves it), plus expired intrinsic.
    const showPrice = expired || mark > PRICE_BLANK_EPS;
    const currentPrice = awaiting ? null : intrinsic != null && intrinsic > 0 ? intrinsic : showPrice ? mark : null;
    let premiumCell: number | null = null;
    if (!expired && showPrice && mark > PRICE_BLANK_EPS) {
      const count = groupCounts.get(groupKey(String(leg.optionType), leg.strike, leg.spreads)) ?? 1;
      const signed = unwind.toLowerCase() === "sell" ? mark * spreadsSize : -mark * spreadsSize;
      premiumCell = signed / count;
    } else if (intrinsic != null && intrinsic > 0) {
      const count = groupCounts.get(groupKey(String(leg.optionType), leg.strike, leg.spreads)) ?? 1;
      // Original Sell pays. Original Buy receives.
      const signed = original.trim().toLowerCase() === "sell" ? -intrinsic : intrinsic;
      premiumCell = (signed * spreadsSize) / count;
    } else if (showPrice && expired && !awaiting) {
      premiumCell = 0;
    }

    optionRows.push({
      options: String(leg.optionType),
      strike: leg.strike,
      spreads: leg.spreads,
      original,
      unwind,
      expiry: leg.expiry,
      quantity,
      issueQuantity,
      currentPrice,
      midPrice: priced.price,
      premium: premiumCell,
      premiumPerSpread,
      sdCode: leg.sdCode ?? priced.code,
      unwindAction: unwind,
      prdPremium,
      unwindPrice,
      premiumOutflowRs,
      expired,
      ...(awaiting ? { awaitingSettlement: true } : {}),
    });
  }

  const premSum = optionRows.reduce((s, r) => s + (r.premium ?? 0), 0);
  const contingentLevel = resolveContingentLevel(product);
  const currentPremOutflowPct = premSum / contingentLevel;

  const marginResidual = product.marginCost * (residual / Math.max(tenor, 1));
  const pricerUnwindValue =
    nbfcGrownValue + premiumGrownValue + currentPremOutflowPct + marginResidual;

  const unwindQuotePct = pricerUnwindValue;
  const unwindQuoteRs = face * unwindQuotePct;

  const grownRounded = roundDeskMoney(grownValueRs);
  const premGrownRounded = roundDeskMoney(premGrownValueRs);
  // Whole issue, so the typed holding does not move the whole-book Unwind Value.
  const outflowRounded = roundDeskMoney(issueOutflowRs);
  // Main Master Unwind Value adds Mobilization × Margin Cost × (Maturity − Unwind) / Tenor.
  const marginResidualRs = roundDeskMoney(product.mobilization * marginResidual);
  const unwindValueRs = roundDeskMoney(
    grownRounded + premGrownRounded + outflowRounded + marginResidualRs,
  );
  const masterEconomics: MasterEconomics = {
    premiumCreditedRs: roundDeskMoney(premiumCreditedRs),
    premiumOutflowRs: outflowRounded,
    amtWithNbfcRs: roundDeskMoney(amtWithNbfcRs),
    grownValueRs: grownRounded,
    premGrownValueRs: premGrownRounded,
    unwindValueRs,
    unwindQuoteRs: roundDeskMoney(unwindValueRs / totalDebs),
  };

  const productIRR = rateZeroCoupon(tenor / 365, face, face * (1 + product.coupon));
  const clientIRR = rateZeroCoupon(invested / 365, face, unwindQuoteRs);
  // Residual IRR never exceeds Product IRR: Active Management's capIrr on Max IRR, the workbook's
  // IF(irr > cap, cap, irr). Max IRR is Product IRR; there is no cap without a coupon or a tenor.
  const residualRate = rateZeroCoupon(residual / 365, unwindQuoteRs, face * (1 + product.coupon));
  const residualIRR =
    residualRate != null && productIRR != null && product.coupon > 0 && tenor > 0
      ? Math.min(residualRate, productIRR)
      : residualRate;

  return {
    productName: product.productName,
    productCode: product.productCode,
    debentures: dens,
    faceValue: face,
    inbuilt: product.inbuilt,
    tranCost: product.tranCost,
    issuanceCost: product.issuanceCost,
    marginCost: product.marginCost,
    initialNiftyLevel: product.initialNiftyLevel,
    contingentLevel,
    deltaDate: product.deltaDate,
    allotmentDate: product.allotmentDate,
    unwindDate: inputs.unwindDate,
    underlying: inputs.underlying || "",
    contingentCoupon: product.coupon,
    tenorDays: tenor,
    residualTenor: residual,
    maturityDate: product.maturityDate,
    spot,

    unwindQuotePct,
    unwindQuoteRs,
    productIRR,
    clientIRR,
    residualIRR,

    totalDebs,
    amountWithNbfc,
    discountingRate: product.prdDiscRate,
    nbfcGrownValue,
    premium: premiumFraction,
    premiumRate,
    premiumGrownValue,
    investedTenorDays: invested,
    currentPremOutflowPct,
    pricerUnwindValue,
    bidAskSpread,

    masterEconomics,
    optionRows,
    awaitingSettlement: [...awaitingDates].sort(),
  };
}
