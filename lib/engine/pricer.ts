import { bidAskSpreadPercent } from "@/lib/active-management/bid-ask";
import { blackScholesDelta, blackScholesPrice } from "@/lib/engine/black-scholes";
import { surfaceVolDecimal } from "@/lib/engine/vol-surface";
import type { OptionLeg, PricerRow, ProductMaster, UnderlyingIndex, VolSurface } from "@/lib/types";
import {
  daysBetween,
  parseISODate,
  roundDeskMoney,
  toSerialDay,
  underlyingFromProductName,
} from "@/lib/utils";

/**
 * Expired option value: intrinsic at the settlement close, never negative, desk money rounding.
 * Put: max(strike − spot, 0). Call: max(spot − strike, 0).
 */
export function expiredIntrinsicMark(spot: number, strike: number, isCall: boolean): number {
  const raw = isCall ? spot - strike : strike - spot;
  return roundDeskMoney(Math.max(raw, 0));
}

export function optionCode(kind: string, expiry: Date, strike: number): string {
  const letter = String(kind).trim().toUpperCase().startsWith("C") ? "C" : "P";
  return `${letter}${toSerialDay(expiry)}${Math.round(strike)}`;
}

/**
 * Price one option leg for a pricer row.
 * The discount yield is the leg's Forward Sell Rate plus one percent (pricer convention).
 * bidAskSpread z: Sell price uses σ − z/2, Buy price uses σ + z/2. null or undefined takes the
 * Bid Ask table, z = 2 × s(expiry) ÷ 100, so Sell is σ − s and Buy is σ + s (workbook Px. Comput K).
 * 0 is no spread.
 *
 * Expired legs (τ ≤ 0, the expiry on or before the valuation date): intrinsic only, at the
 * index close on that leg's expiry (settlementSpot). Call max(S − K, 0), put max(K − S, 0).
 * Price, Sell and Buy are that one value: no volatility, no time value, no forward or
 * discount, no Bid Ask spread, only desk money rounding. Implied Volatility, Volatility
 * Bump, Forward Growth, Discount Yield, Bid Offer and Delta do not apply (stored 0, shown
 * "-"); spot is the settlement close. Without a close the row is awaitingSettlement, priced 0.
 */
export function priceLeg(args: {
  leg: OptionLeg;
  spot: number;
  valuationDate: Date;
  surface: VolSurface;
  bidAskSpread?: number | null;
  underlying?: UnderlyingIndex;
  /** Index close on the leg's expiry day, for an expired leg. null or missing: awaiting that close. */
  settlementSpot?: number | null;
}): PricerRow {
  const { leg, spot, valuationDate, surface } = args;
  const bidAsk = args.bidAskSpread ?? (2 * bidAskSpreadPercent(leg.expiry)) / 100;
  const maturity = parseISODate(leg.expiry);
  const tauDays = daysBetween(valuationDate, maturity);
  const tauYears = tauDays / 365;
  const isCall = String(leg.optionType).toLowerCase().startsWith("c");
  const expired = tauYears <= 0;

  // Expired: intrinsic at the settlement close, the same value for Sell and Buy.
  if (expired) {
    const close =
      args.settlementSpot != null && Number.isFinite(args.settlementSpot) && args.settlementSpot > 0
        ? args.settlementSpot
        : null;
    const intrinsic = close == null ? 0 : expiredIntrinsicMark(close, leg.strike, isCall);
    return {
      code: leg.sdCode || optionCode(leg.optionType, maturity, leg.strike),
      strike: leg.strike,
      maturity: maturity.toISOString(),
      valuationDate: valuationDate.toISOString(),
      optionType: String(leg.optionType),
      spot: close ?? spot,
      forwardGrowth: 0,
      discountYield: 0,
      volatility: 0,
      volBump: 0,
      bidOffer: 0,
      price: intrinsic,
      sellPrice: intrinsic,
      buyPrice: intrinsic,
      delta: 0,
      expired: true,
      awaitingSettlement: close == null,
    };
  }

  const { volBump, vol, fwd } = surfaceVolDecimal(
    surface,
    leg.strike,
    maturity,
    spot,
    args.underlying ?? "Nifty",
  );
  const discountYield = fwd + 0.01;

  const base = {
    spot,
    strike: leg.strike,
    tauYears,
    forwardGrowth: fwd,
    discountYield,
    vol,
    isCall,
  };

  // Black–Scholes mid/sides, then ROUND to two decimals like Excel currency cells.
  // Outflow and the Options Book use these rounded marks — never raw float noise.
  // Non-finite / error paths match Excel IFERROR → 0.
  const midRaw = blackScholesPrice(base);
  const sellRaw = blackScholesPrice({ ...base, vol: Math.max(vol - bidAsk / 2, 1e-8) });
  const buyRaw = blackScholesPrice({ ...base, vol: vol + bidAsk / 2 });
  const price = roundDeskMoney(Number.isFinite(midRaw) ? midRaw : 0);
  const sellPrice = roundDeskMoney(Number.isFinite(sellRaw) ? sellRaw : 0);
  const buyPrice = roundDeskMoney(Number.isFinite(buyRaw) ? buyRaw : 0);
  const deltaRaw = blackScholesDelta(base);
  const delta = Number.isFinite(deltaRaw) ? deltaRaw : 0;

  return {
    code: leg.sdCode || optionCode(leg.optionType, maturity, leg.strike),
    strike: leg.strike,
    maturity: maturity.toISOString(),
    valuationDate: valuationDate.toISOString(),
    optionType: String(leg.optionType),
    spot,
    forwardGrowth: fwd,
    discountYield,
    volatility: vol,
    volBump,
    bidOffer: bidAsk,
    price,
    sellPrice,
    buyPrice,
    delta,
    expired: false,
  };
}

export function priceProductBook(args: {
  product: ProductMaster;
  spot: number;
  valuationDate: string;
  surface: VolSurface;
  /** As priceLeg: null or undefined takes the Bid Ask table per leg; a number is a flat z. */
  bidAskSpread?: number | null;
  underlying?: UnderlyingIndex;
  /** Index close on or before each expired leg's expiry (YYYY-MM-DD → close). */
  expirySpots?: Record<string, number>;
}): PricerRow[] {
  const vd = parseISODate(args.valuationDate);
  const underlying =
    args.underlying ?? underlyingFromProductName(args.product.productName, args.product.productCode);
  const legs = args.product.legs;
  const qtyDriven = legs.some(
    (l) => l.reqQuantity != null && Number.isFinite(l.reqQuantity) && l.reqQuantity !== 0,
  );
  const liveLegs = qtyDriven
    ? legs.filter(
        (l) => l.reqQuantity != null && Number.isFinite(l.reqQuantity) && l.reqQuantity !== 0,
      )
    : legs;
  return liveLegs.map((leg) =>
    priceLeg({
      leg,
      spot: args.spot,
      valuationDate: vd,
      surface: args.surface,
      bidAskSpread: args.bidAskSpread,
      underlying,
      settlementSpot: args.expirySpots?.[String(leg.expiry).slice(0, 10)] ?? null,
    }),
  );
}

/** Master Unwind Prices: Unwind Action Buy → Buy price (col AA); Sell → Sell price (col Z). */
export function unwindMarkPrice(row: PricerRow, originalSide: string): number {
  const side = originalSide.trim().toLowerCase();
  if (side === "sell") return row.buyPrice;
  return row.sellPrice;
}
