// blankReasons.ts
// Turns "this value is null" into a plain-English reason, shown as a tooltip
// on blank ("—") cells via <BlankCell>.
//
// Values go blank for a handful of reasons (see LpOffer.missingData):
//   - required items / BPC materials with no sell orders → costs unknown
//   - output item with no sell orders                    → revenue unknown
//   - no sales in the volume window (3/7/30 days)         → weekly volume unknown
//   - LP purchase price not set for the corp             → true profit unknown
// Each function below explains one kind of value, following the same chain
// the numbers are calculated in.

import type { LpOffer } from '../api/lp';

const FALLBACK = 'Not enough market data to calculate this.';

const NO_OFFER =
  'Live offer data isn\'t available — it may still be loading, or CCP removed this offer from the LP store.';

const NO_LP_PRICE =
  'Set the LP purchase price (ISK/LP you pay) for this corporation to see this.';

/** "A, B, C and 2 more" */
function listNames(names: string[], max = 3): string {
  if (names.length <= max) return names.join(', ');
  return `${names.slice(0, max).join(', ')} and ${names.length - max} more`;
}

/** Why total cost is unknown (an input has no price). */
function costReason(o: LpOffer): string | null {
  const items = o.missingData?.unpricedItems ?? [];
  if (items.length === 0) return null;
  return `No sell orders on the market for: ${listNames(items)} — so the cost can't be priced.`;
}

/** Why revenue is unknown (the output has no price). */
function revenueReason(o: LpOffer): string | null {
  if (!o.missingData?.noSellOrders) return null;
  return `No sell orders for ${o.typeName} right now — so there's no market price to sell at.`;
}

/** Market Price column. */
export function marketPriceBlankReason(o: LpOffer): string {
  return revenueReason(o) ?? FALLBACK;
}

/** Other Costs and Break-even columns (they only depend on costs). */
export function costBlankReason(o: LpOffer): string {
  return costReason(o) ?? FALLBACK;
}

/** Profit / ISK-per-LP — needs both costs and revenue. */
export function profitBlankReason(o: LpOffer): string {
  const reasons = [revenueReason(o), costReason(o)].filter((r): r is string => r !== null);
  return reasons.length > 0 ? reasons.join('\n') : FALLBACK;
}

/** ISK/LP earned when the live offer may be missing (Planning / Doing pages). */
export function iskPerLpBlankReason(o: LpOffer | null): string {
  return o ? profitBlankReason(o) : NO_OFFER;
}

/** Sell Cap/wk and Runs/wk — need recent trading volume. */
export function volumeBlankReason(o: LpOffer): string {
  if (!o.missingData?.noRecentSales) return FALLBACK;
  const days = o.missingData.volumeWindowDays;
  return (
    `No sales of ${o.typeName} in the last ${days} days of market history — so weekly volume ` +
    `can't be estimated. Newly added items need a few days of trading first` +
    (days < 30 ? ', or try a longer volume window.' : '.')
  );
}

/** True Profit (per redemption) — needs profit and an LP purchase price. */
export function trueProfitBlankReason(o: LpOffer | null, purchasePrice: number | null): string {
  if (!o) return NO_OFFER;
  if (purchasePrice === null) return NO_LP_PRICE;
  return profitBlankReason(o);
}

/**
 * Weekly figures (Profit/Cap, capital, ROI, redemptions/week) — need everything
 * True Profit needs, plus trading volume.
 */
export function weeklyBlankReason(o: LpOffer | null, purchasePrice: number | null): string {
  if (!o) return NO_OFFER;
  if (purchasePrice === null || o.profit === null) return trueProfitBlankReason(o, purchasePrice);
  return volumeBlankReason(o);
}
