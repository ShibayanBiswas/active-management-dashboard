export type OptionSide = "Buy" | "Sell";
export type OptionKind = "Put" | "Call";

export type PricingParamPoint = {
  date: string;
  volBump: number;
  fwdSellRate: number;
};

export type VolSurface = {
  monthKey: string;
  label: string;
  deepStrike: number;
  moneyness: number[];
  /** Strikes aligned to D..W (deep + moneyness strikes) */
  strikes: number[];
  expiries: string[];
  /** vols as percent points e.g. 13.39 = 13.39% */
  volsPercent: number[][];
  pricingParams: PricingParamPoint[];
  /**
   * Monthly 100% Nifty strike anchor from Surface Parameters (Strike Change percents × this price).
   * Vol interpolation uses percent × the matching index reference; Black–Scholes still uses the live unwind spot.
   */
  referenceUnderlyingPrice?: number;
  /** Monthly 100% Sensex strike anchor (August 2026: 78,094.64 as of 1 Aug 2026). */
  referenceSensexPrice?: number;
  /** Default bid-ask vol spread from the monthly input file. */
  bidAskSpread?: number;
  /**
   * Shown only, never stored: where each reference price on the desk comes from. Set when the desk
   * presents the surface; an index without a price has no entry.
   */
  referencePriceSource?: { nifty?: ReferencePriceSource; sensex?: ReferencePriceSource };
};

/** Where a reference price the desk shows comes from. */
export type ReferencePriceSource = {
  /** "surface": the price the desk marked the surface at (upload or editor). "yahoo": the fallback close. */
  source: "surface" | "yahoo";
  /** "From The Surface", or "Yahoo Close On Or Before 1-Nov-2026". */
  label: string;
  /** The Yahoo session the fallback close is from; null for the surface's own price. */
  priceAsOfDate: string | null;
};

export type OptionLeg = {
  optionType: OptionKind | string;
  strike: number;
  spreads: number;
  originalSide: OptionSide | string;
  expiry: string;
  reqQuantity?: number;
  sdCode?: string;
  /** Per-leg product price used for the Product Premium column. */
  prdPrice?: number;
  unwindPrice?: number | null;
  /** Quantity divisor (1 = full, 3 = one third for most quarterly legs). */
  qtyDivisor?: number;
};

export type ProductMaster = {
  productName: string;
  productCode: string;
  tradeDate: string;
  allotmentDate: string;
  maturityDate: string;
  deltaDate: string;
  tenorDays: number;
  mobilization: number;
  unwinds: number;
  initialNiftyLevel: number;
  contingentLevel: number;
  prdDiscRate: number;
  premDiscRate: number;
  formulae: string;
  coupon: number;
  faceValue: number;
  inbuilt: number;
  tranCost: number;
  issuanceCost: number;
  marginCost: number;
  marginFundingRate: number;
  totalFundsForMargin: number;
  prdPrice: number;
  /** Option book premium as fraction of mobilization. */
  premiumFraction?: number;
  /** ISIN from the Primary product register, matched by series and name at collate time. */
  isin?: string;
  legs: OptionLeg[];
};

export type UnderlyingIndex = "Nifty" | "Sensex";

export type UnwindInputs = {
  productName?: string;
  productCode?: string;
  debentures: number;
  unwindDate: string;
  /** Pricing spot for the chosen underlying. */
  spot: number;
  sensex?: number | null;
  nifty?: number | null;
  /** Defaults from the product name: Sensex if the name matches Sensex / BSE Sensex, otherwise Nifty. */
  underlying?: UnderlyingIndex | "";
  /**
   * Bid-ask vol spread z, decimal vol from bid to offer: Sell uses σ − z/2, Buy uses σ + z/2.
   * null or undefined means the Bid Ask table: each leg takes z = 2 × s(expiry) ÷ 100
   * (lib/active-management/bid-ask.ts). 0 means no spread.
   */
  bidAskSpread?: number | null;
  /** Index close on/before each expired leg expiry (YYYY-MM-DD → spot). */
  expirySpots?: Record<string, number>;
};

export type OptionTableRow = {
  options: string;
  strike: number;
  spreads: number;
  original: string;
  unwind: string;
  expiry: string;
  /** Unwind Quantity: Required Quantity scaled to the typed Number of Debentures. */
  quantity: number;
  /** Required Quantity on the whole issue (Main Master Req. Quantity). */
  issueQuantity: number;
  /** Calculator Current Price: the side mark (Main Master AB) while live, intrinsic once expired. */
  currentPrice: number | null;
  /**
   * Active Management only: the Pricer mid, no Bid Ask spread (0 once expired). Expected
   * Difference reads it, since nothing is unwound at maturity.
   */
  midPrice: number;
  /** Calculator signed premium used for Current Premium Outflow percent. */
  premium: number | null;
  /** Product Master Product Price — the Options Book Product Premium Per Spread, unsigned. */
  premiumPerSpread: number | null;
  /** Master SD Codes column. */
  sdCode: string;
  /** Master Unwind Action (flip of original). */
  unwindAction: string;
  /** Master Prd Premium = PrdPrice × −ReqQuantity. */
  prdPremium: number;
  /** Dynamic full-column BS unwind price (Master Unwind Prices). */
  unwindPrice: number;
  /** Premium Outflow Amount on the typed holding = Unwind Price × Unwind Quantity. */
  premiumOutflowRs: number;
  /** True when τ ≤ 0 on the unwinding date (desk expired-put rules apply). */
  expired: boolean;
  /** Expired, but the index close on its expiry is not available yet: priced 0 and left out of the totals. */
  awaitingSettlement?: boolean;
};

/** Whole-book rupee economics, computed dynamically. */
export type MasterEconomics = {
  premiumCreditedRs: number;
  /** Whole issue: Σ Unwind Price × Required Quantity (Main Master Premium outflow). */
  premiumOutflowRs: number;
  amtWithNbfcRs: number;
  grownValueRs: number;
  premGrownValueRs: number;
  unwindValueRs: number;
  unwindQuoteRs: number;
};

export type UnwindResult = {
  productName: string;
  productCode: string;
  debentures: number;
  faceValue: number;
  inbuilt: number;
  tranCost: number;
  issuanceCost: number;
  marginCost: number;
  initialNiftyLevel: number;
  contingentLevel: number;
  deltaDate: string;
  allotmentDate: string;
  unwindDate: string;
  underlying?: UnderlyingIndex | "";
  contingentCoupon: number;
  tenorDays: number;
  residualTenor: number;
  maturityDate: string;
  spot: number;

  unwindQuotePct: number;
  unwindQuoteRs: number;
  /** Null when there is no rate (rateZeroCoupon), shown as "-". */
  productIRR: number | null;
  clientIRR: number | null;
  residualIRR: number | null;

  totalDebs: number;
  amountWithNbfc: number;
  discountingRate: number;
  nbfcGrownValue: number;
  premium: number;
  premiumRate: number;
  premiumGrownValue: number;
  investedTenorDays: number;
  currentPremOutflowPct: number;
  pricerUnwindValue: number;
  /** The flat z the unwind ran with; null when each leg took its Bid Ask table spread (see each Pricer row's bidOffer). */
  bidAskSpread: number | null;

  masterEconomics: MasterEconomics;
  optionRows: OptionTableRow[];
  /**
   * Expiry days (YYYY-MM-DD) of expired legs still waiting for their settlement close. While it is
   * not empty, Premium Outflow, Unwind Value, the Unwind Quote and the client and residual IRRs leave
   * those legs out and the screens say so.
   */
  awaitingSettlement?: string[];
};

export type PricerRow = {
  code: string;
  strike: number;
  maturity: string;
  valuationDate: string;
  optionType: string;
  spot: number;
  forwardGrowth: number;
  discountYield: number;
  volatility: number;
  volBump: number;
  bidOffer: number;
  price: number;
  sellPrice: number;
  buyPrice: number;
  delta: number;
  /** True when the valuation date is on or after expiry: price, sell and buy are the intrinsic at the settlement close. */
  expired: boolean;
  /** Expired, but its settlement close is not available yet (priced 0, shown "Awaiting settlement close"). */
  awaitingSettlement?: boolean;
};
