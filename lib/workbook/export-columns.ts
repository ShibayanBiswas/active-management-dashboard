import type { PricerRow } from "@/lib/types";
import { deskBlank, formatDeskDate, formatDeskDateFull, formatNumber, formatPct } from "@/lib/utils";

/**
 * Shared screen-export column contracts — keep UI tables and Excel/PDF downloads aligned.
 */

/** Active Management columns that close the Product Book. One value per product, repeated on each leg row. */
export const ACTIVE_MANAGEMENT_BOOK_HEADERS = [
  "Current Internal Rate of Return",
  "Expected Internal Rate of Return",
  "Expected Difference",
  "Exit Value",
  "Mobilization",
  "Actual Target",
  "Effective Target",
  "Observations Passed",
  "Observations Left",
  "Pending Observations",
  "Observation Start Date",
  "Observation End Date",
  "Next Observation Date",
  "Average So Far",
  "Observation Status",
] as const;

export const PRODUCT_BOOK_HEADERS = [
  "Sr. No.",
  "Product Name",
  "Product Code",
  "Unwind Quote Amount",
  "Date As Of Today",
  "Product Internal Rate of Return",
  "Client Internal Rate of Return",
  "Premium Outflow",
  "Residual Internal Rate of Return",
  "Face Value",
  "Initial Underlying Level",
  "Contingent Coupon",
  "Inbuilt",
  "Transaction Cost",
  "Issuance Cost",
  "Margin Cost",
  "Delta Date",
  "Allotment Date",
  "Maturity Date",
  "Tenor",
  "Invested Tenor",
  "Residual Tenor",
  "Option Type",
  "Strike Price",
  "Number of Spreads",
  "Original Buy or Sell",
  "Unwind Buy or Sell",
  "Unwind Quantity",
  "Option Expiry Date",
  "Product Premium Per Spread",
  "Product Premium Amount",
  "Unwind Option Price",
  "Premium Outflow Amount",
  ...ACTIVE_MANAGEMENT_BOOK_HEADERS,
] as const;

export const POST_OBSERVATION_HEADERS = [
  "Sr. No.",
  "Product Name",
  "Product Code",
  "Initial Price Per Debenture",
  "Contingent Coupon",
  "Expected Maturity Quote",
  "Unwind Quote Amount",
  "Net Mobilisation",
  "Expected Amount",
  "Unwind Amount",
  "Residual Tenure",
  "Total Debentures in Issue",
  "Amount with NBFC Percent",
  "NBFC Grown Value Percent",
  "Premium Credited Percent",
  "Premium Grown Value Percent",
  "Current Premium Outflow Percent",
  "Total Funds For Margin",
  "Amount with NBFC Rupees",
  "NBFC Grown Value Rupees",
  "Premium Credited",
  "Premium Grown Value Rupees",
  "Premium Outflow",
  "Difference",
  "Expected Difference",
] as const;

export const OPTION_BOOK_HEADERS = [
  "Option Type",
  "Strike Price",
  "Number of Spreads",
  "Original Buy or Sell",
  "Unwind Buy or Sell",
  "Unwind Quantity",
  "Option Expiry Date",
  "Product Premium Per Spread",
  "Product Premium Amount",
  "Unwind Option Price",
  "Premium Outflow Amount",
] as const;

export const PRICER_TABLE_HEADERS = [
  "Strike Price",
  "Option Expiry Date",
  "Unwinding Date",
  "Option Type",
  "Underlying Spot Level",
  "Forward Growth Rate",
  "Discount Yield",
  "Implied Volatility",
  "Volatility Bump",
  "Bid Offer Spread",
  "Mid Price",
  "Sell Price",
  "Buy Price",
  "Option Delta",
] as const;

/**
 * How Product Book download columns relate to Main Master XLSM inputs vs engine output.
 * XLSM derived columns (Unwind Quote, Grown Value, deltas) are never uploaded — recomputed.
 */
export const PRODUCT_BOOK_SOURCE_MAP: ReadonlyArray<{
  header: (typeof PRODUCT_BOOK_HEADERS)[number];
  source: "master" | "engine" | "desk";
  xlsmOrNote: string;
}> = [
  { header: "Sr. No.", source: "desk", xlsmOrNote: "Desk serial (not on Main Master)" },
  { header: "Product Name", source: "master", xlsmOrNote: "Product" },
  { header: "Product Code", source: "master", xlsmOrNote: "Product Code (ISIN / series)" },
  { header: "Unwind Quote Amount", source: "engine", xlsmOrNote: "Recomputed Unwind Quote (Face × Quote %)" },
  { header: "Date As Of Today", source: "desk", xlsmOrNote: "Asia/Kolkata as-of (not a master column)" },
  { header: "Product Internal Rate of Return", source: "engine", xlsmOrNote: "Solved from cash amounts" },
  { header: "Client Internal Rate of Return", source: "engine", xlsmOrNote: "Solved from cash amounts" },
  { header: "Premium Outflow", source: "engine", xlsmOrNote: "NBFC Book Values Premium Outflow card (rupees)" },
  { header: "Residual Internal Rate of Return", source: "engine", xlsmOrNote: "Solved from cash amounts" },
  { header: "Face Value", source: "master", xlsmOrNote: "Face Value" },
  { header: "Initial Underlying Level", source: "master", xlsmOrNote: "Initial Underlying Level (Nifty or Sensex; legacy uploads may say Initial Nifty Level)" },
  { header: "Contingent Coupon", source: "master", xlsmOrNote: "Coupon (1 → 100%, 1.18 → 118%)" },
  { header: "Inbuilt", source: "master", xlsmOrNote: "Reported Inbuilt" },
  { header: "Transaction Cost", source: "master", xlsmOrNote: "Tran Cost (%)" },
  { header: "Issuance Cost", source: "master", xlsmOrNote: "Issuance Cost" },
  { header: "Margin Cost", source: "master", xlsmOrNote: "Margin Cost (blank → 0)" },
  { header: "Delta Date", source: "master", xlsmOrNote: "Often Trade Date / Month alias on older books" },
  { header: "Allotment Date", source: "master", xlsmOrNote: "Allotment Date" },
  { header: "Maturity Date", source: "master", xlsmOrNote: "Maturity Date — desk Ongoing gate" },
  { header: "Tenor", source: "master", xlsmOrNote: "Tenor (days)" },
  { header: "Invested Tenor", source: "engine", xlsmOrNote: "Allotment → as-of day count" },
  { header: "Residual Tenor", source: "engine", xlsmOrNote: "Tenor − Invested (floored at 0)" },
  { header: "Option Type", source: "master", xlsmOrNote: "Option Type on the leg" },
  { header: "Strike Price", source: "master", xlsmOrNote: "Strike Price" },
  { header: "Number of Spreads", source: "master", xlsmOrNote: "Number of Spreads" },
  { header: "Original Buy or Sell", source: "master", xlsmOrNote: "Original Buy or Sell" },
  { header: "Unwind Buy or Sell", source: "engine", xlsmOrNote: "Flip of Original Buy or Sell" },
  { header: "Unwind Quantity", source: "engine", xlsmOrNote: "Required Quantity scaled to the holding" },
  { header: "Option Expiry Date", source: "master", xlsmOrNote: "Option Expiry Date, synced to New Primary Observation Average 1–7" },
  { header: "Product Premium Per Spread", source: "master", xlsmOrNote: "Absolute Product Price on the leg" },
  { header: "Product Premium Amount", source: "engine", xlsmOrNote: "Product Price × −Required Quantity" },
  { header: "Unwind Option Price", source: "engine", xlsmOrNote: "Options Book unwind mark (expired Sell put = intrinsic)" },
  { header: "Premium Outflow Amount", source: "engine", xlsmOrNote: "Options Book premium outflow for the leg" },
  { header: "Current Internal Rate of Return", source: "engine", xlsmOrNote: "Client Internal Rate of Return capped at Product Internal Rate of Return" },
  { header: "Expected Internal Rate of Return", source: "engine", xlsmOrNote: "Client Internal Rate of Return of the unwind at the Unwinding Calculator Spot Level (today's spot when not edited), capped at Product Internal Rate of Return" },
  { header: "Expected Difference", source: "engine", xlsmOrNote: "Difference expected at maturity, priced at the same level as Expected Internal Rate of Return" },
  { header: "Exit Value", source: "engine", xlsmOrNote: "Book unwind value at today's spot" },
  { header: "Mobilization", source: "master", xlsmOrNote: "Mobilization Amount" },
  { header: "Actual Target", source: "master", xlsmOrNote: "Target Nifty, else the highest originally sold Put strike" },
  { header: "Effective Target", source: "engine", xlsmOrNote: "Average the observations left must print for the final average to reach the Actual Target" },
  { header: "Observations Passed", source: "engine", xlsmOrNote: "Option Expiry Dates on or before the as-of day" },
  { header: "Observations Left", source: "engine", xlsmOrNote: "Option Expiry Dates after the as-of day" },
  { header: "Pending Observations", source: "engine", xlsmOrNote: "The Option Expiry Dates still to come, as months" },
  { header: "Observation Start Date", source: "master", xlsmOrNote: "Earliest Option Expiry Date" },
  { header: "Observation End Date", source: "master", xlsmOrNote: "Latest Option Expiry Date" },
  { header: "Next Observation Date", source: "engine", xlsmOrNote: "First Option Expiry Date after the as-of day" },
  { header: "Average So Far", source: "engine", xlsmOrNote: "Average index close on the passed Option Expiry Dates" },
  { header: "Observation Status", source: "engine", xlsmOrNote: "No Observations, Not Started, Observations Live or Observations Done" },
];

/** Shown in place of a price, and of the totals that need it, while an expired leg waits for its settlement close. */
export const AWAITING_SETTLEMENT = "Awaiting settlement close";

/**
 * Pricer Table text cells, in PRICER_TABLE_HEADERS order. A live leg shows its Black–Scholes row.
 * An expired leg shows its intrinsic at the settlement close (Underlying Spot Level is that close);
 * Forward Growth, Discount Yield, Implied Volatility, Volatility Bump, Bid Offer Spread and Delta do
 * not apply and show "-". A leg still waiting for its close shows AWAITING_SETTLEMENT in the prices.
 */
export function pricerRowText(r: PricerRow): string[] {
  const na = r.expired;
  const waiting = r.expired && r.awaitingSettlement === true;
  const price = (v: number) => (waiting ? AWAITING_SETTLEMENT : formatNumber(Number.isFinite(v) ? v : 0, 2));
  const pct = (v: number) => (na ? "-" : formatPct(Number.isFinite(v) ? v : 0));
  return [
    formatNumber(r.strike, 0),
    formatDeskDate(r.maturity),
    formatDeskDate(r.valuationDate),
    deskBlank(r.optionType),
    waiting ? "-" : formatNumber(r.spot, 2),
    pct(r.forwardGrowth),
    pct(r.discountYield),
    pct(r.volatility),
    pct(r.volBump),
    pct(r.bidOffer),
    price(r.price),
    price(r.sellPrice),
    price(r.buyPrice),
    na ? "-" : formatNumber(Number.isFinite(r.delta) ? r.delta : 0, 6),
  ];
}

/** A total that needs a leg still waiting for its settlement close shows AWAITING_SETTLEMENT instead. */
export function awaitingOr<T>(result: { awaitingSettlement?: string[] } | null | undefined, value: T): T | string {
  return result?.awaitingSettlement?.length ? AWAITING_SETTLEMENT : value;
}

/** The line shown above an unwind whose expired legs are still waiting for a settlement close; null when none is. */
export function awaitingSettlementNote(result: { awaitingSettlement?: string[] } | null | undefined): string | null {
  const days = result?.awaitingSettlement ?? [];
  if (!days.length) return null;
  return `${AWAITING_SETTLEMENT} for ${days.map((day) => formatDeskDateFull(day)).join(", ")}. The expired legs on ${days.length === 1 ? "that day" : "those days"} are priced at their intrinsic once the index close is available; until then Premium Outflow, Unwind Value, the Unwind Quote and the Client and Residual IRRs leave them out.`;
}
