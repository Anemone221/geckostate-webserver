// lpCalc.ts
// Shared calculation helpers for the LP planning and doing pages.
//
// The key insight: LP is purchased from third-party sellers at `purchasePrice` ISK/LP.
// So the "true profit" of an LP offer is:
//   trueProfit = profit - (lpCost × purchasePrice)
//
// where `profit` = ISK earned per redemption BEFORE LP purchase cost
//   (i.e. afterTaxSell - iskCost - otherCost - logisticsCost, from the backend)

import type { LpOffer } from '../api/lp';
import type { MarketDepthResult } from '../api/marketDepth';

// Re-export formatters so existing imports from lpCalc keep working
export { fmtIsk, fmtPct, fmtNum } from './formatters';

export interface WeeklyProjection {
  trueProfit:           number | null;   // ISK profit per redemption after LP purchase
  weeklyRedemptions:    number | null;
  weeklyLpSpend:        number | null;
  weeklyLpPurchaseCost: number | null;
  weeklyIskCost:        number | null;   // iskCost + otherCost + logisticsCost per redemption × redemptions
  weeklyCapitalNeeded:  number | null;
  weeklyNetProfit:      number | null;
  weeklyROIPct:         number | null;
}

/**
 * Computes per-redemption true profit and weekly projections.
 *
 * @param offer         LP offer from the backend (profit already factors in isk/logistics costs)
 * @param purchasePrice ISK per LP unit (what the user pays to buy LP from third parties)
 */
export function calcWeekly(offer: LpOffer, purchasePrice: number | null): WeeklyProjection {
  const empty: WeeklyProjection = {
    trueProfit:           null,
    weeklyRedemptions:    null,
    weeklyLpSpend:        null,
    weeklyLpPurchaseCost: null,
    weeklyIskCost:        null,
    weeklyCapitalNeeded:  null,
    weeklyNetProfit:      null,
    weeklyROIPct:         null,
  };

  // True profit (per redemption) needs a known profit and an LP purchase price.
  // Without a price, the backend leaves LP cost out of its profit, so showing
  // it as "true" profit would overstate it.
  if (purchasePrice === null || offer.profit === null) return empty;

  // Backend profit already includes LP purchase cost in totalCost
  const trueProfit = offer.profit;

  // The WEEKLY figures also need trading volume. An item with no recent sales
  // still has a known per-redemption profit — just no weekly estimate.
  if (offer.maxWeeklySellUnits === null || offer.totalCost === null) {
    return { ...empty, trueProfit };
  }

  const weeklyRedemptions    = Math.ceil(offer.maxWeeklySellUnits / offer.quantity);
  const weeklyLpSpend        = weeklyRedemptions * offer.lpCost;
  const weeklyLpPurchaseCost = weeklyLpSpend * purchasePrice;
  // totalCost already includes LP purchase cost
  const weeklyIskCost        = weeklyRedemptions * offer.totalCost;
  const weeklyCapitalNeeded  = weeklyIskCost;
  const weeklyNetProfit      = trueProfit * weeklyRedemptions;
  const weeklyROIPct         = weeklyCapitalNeeded > 0
    ? (weeklyNetProfit / weeklyCapitalNeeded) * 100
    : null;

  return {
    trueProfit,
    weeklyRedemptions,
    weeklyLpSpend,
    weeklyLpPurchaseCost,
    weeklyIskCost,
    weeklyCapitalNeeded,
    weeklyNetProfit,
    weeklyROIPct,
  };
}

/**
 * Weekly ISK cost of an offer's required items, priced by "walking" the sell
 * order book (cheapest orders first) instead of using the single best price.
 *
 * Market depth is fetched per item for the TOTAL weekly quantity across all
 * selected offers. When several offers need the same item, each offer is
 * charged its proportional share: (its qty / total qty) × total walked cost.
 * Items without depth data fall back to unitPrice × qty.
 *
 * @param offer             The LP offer
 * @param weeklyRedemptions How many times per week the offer is redeemed
 * @param depthMap          Order-book walk results keyed by typeId
 */
export function walkedRequiredItemsCost(
  offer: LpOffer,
  weeklyRedemptions: number,
  depthMap: Map<number, MarketDepthResult>,
): number {
  let total = 0;
  for (const item of offer.requiredItems) {
    const qty = item.quantity * weeklyRedemptions;
    const depth = depthMap.get(item.typeId);
    if (depth && depth.quantityRequested > 0) {
      total += (qty / depth.quantityRequested) * depth.totalCost;
    } else {
      total += (item.unitPrice ?? 0) * qty;
    }
  }
  return total;
}

// ─── Offer plan board calculations ───────────────────────────────────────────
// Pure functions behind the Planning / Currently Doing pages. They live here
// (not inside the useOfferPlanBoard hook) so they can be unit-tested with
// plain inputs — the hook just memoizes them.

/** The fields of a plan row these calculations need. */
export interface PlanCalcRow {
  corporationId:   number;
  corporationName: string;
  offerId:         number;
  typeName:        string;
  offer:           LpOffer | null;
  iskPaid:         number | null;
  proj:            WeeklyProjection;
}

/** Stable identifier for a row: an offer is unique within its corp. */
export const offerKey = (r: { corporationId: number; offerId: number }) =>
  `${r.corporationId}-${r.offerId}`;

export interface MaterialRow {
  typeId:     number;
  typeName:   string;
  weeklyQty:  number;
  unitPrice:  number | null;
  weeklyCost: number | null;
}

/**
 * Aggregates LP store redemption requirements (ISK fee + required items) across
 * rows. Does NOT include BPC manufacturing materials — only what you hand over
 * at the LP store counter each week. Items are merged by typeId, sorted by name.
 */
export function aggregateMaterials(rows: PlanCalcRow[]): {
  weeklyIskFee: number;
  items:        MaterialRow[];
} {
  const weeklyIskFee = rows.reduce((sum, r) => {
    return sum + (r.offer?.iskCost ?? 0) * (r.proj.weeklyRedemptions ?? 0);
  }, 0);

  const matMap = new Map<number, MaterialRow>();
  rows.forEach((r) => {
    const redem = r.proj.weeklyRedemptions ?? 0;
    if (redem === 0 || !r.offer) return;
    r.offer.requiredItems.forEach((item) => {
      const weeklyQty = item.quantity * redem;
      const existing = matMap.get(item.typeId);
      if (existing) {
        existing.weeklyQty += weeklyQty;
        existing.weeklyCost = existing.unitPrice != null
          ? existing.unitPrice * existing.weeklyQty
          : null;
      } else {
        matMap.set(item.typeId, {
          typeId:     item.typeId,
          typeName:   item.typeName,
          weeklyQty,
          unitPrice:  item.unitPrice,
          weeklyCost: item.unitPrice != null ? item.unitPrice * weeklyQty : null,
        });
      }
    });
  });

  return {
    weeklyIskFee,
    items: [...matMap.values()].sort((a, b) => a.typeName.localeCompare(b.typeName)),
  };
}

/**
 * Per-row costs using order-book-walked prices for required items (instead of
 * the naive best sell price), keyed by offerKey():
 *   capitalMap    — weekly capital needed (LP purchase + ISK fee + items + mfg + logistics)
 *   trueProfitMap — profit per redemption after paying for the LP
 * Rows without an offer, LP rate, weekly redemptions or sell price are skipped.
 */
export function computeWalkedCosts(
  rows: PlanCalcRow[],
  depthMap: Map<number, MarketDepthResult>,
): { capitalMap: Map<string, number>; trueProfitMap: Map<string, number> } {
  const capitalMap    = new Map<string, number>();
  const trueProfitMap = new Map<string, number>();

  rows.forEach((r) => {
    const { offer, iskPaid, proj } = r;
    if (!offer || iskPaid == null || proj.weeklyRedemptions == null) return;
    if (offer.afterTaxSell == null) return;
    const wr = proj.weeklyRedemptions;

    const lpPurchaseCost  = iskPaid * offer.lpCost * wr;
    const weeklyIskFee    = offer.iskCost * wr;
    const weeklyLogistics = offer.logisticsCost * wr;
    const weeklyMfgCost   = offer.bpcMaterialCost != null ? offer.bpcMaterialCost * wr : 0;
    const walkedItemsCost = walkedRequiredItemsCost(offer, wr, depthMap);

    const key = offerKey(r);
    capitalMap.set(key, lpPurchaseCost + weeklyIskFee + walkedItemsCost + weeklyMfgCost + weeklyLogistics);

    // True profit per redemption using walked costs
    const walkedTotalCost = offer.iskCost + (walkedItemsCost / wr) + offer.logisticsCost + (offer.bpcMaterialCost ?? 0);
    const walkedProfit    = offer.afterTaxSell - walkedTotalCost;
    trueProfitMap.set(key, walkedProfit - offer.lpCost * iskPaid);
  });

  return { capitalMap, trueProfitMap };
}

/** Profit-per-unit bars for the chart (walked profit where available). */
export function buildProfitChartData(
  rows: PlanCalcRow[],
  trueProfitMap: Map<string, number>,
): { name: string; value: number }[] {
  return rows
    .filter((r) => r.offer != null && (trueProfitMap.has(offerKey(r)) || r.proj.trueProfit != null))
    .map((r) => {
      const profit = trueProfitMap.get(offerKey(r)) ?? r.proj.trueProfit!;
      return { name: r.typeName, value: profit / (r.offer!.quantity || 1) };
    });
}

export interface PlanTotals {
  /** Weekly LP needed per corp — each corp's LP pool is separate */
  lpByCorp:           Map<string, number>;
  /** Weekly required items + mfg + logistics cost per corp (walked prices) */
  reqItemsCostByCorp: Map<string, number>;
  totalCapital:       number;
  totalProfit:        number;
  roi:                number | null;
  /** True when some rows had no projection data and were left out */
  partial:            boolean;
}

/**
 * Weekly totals across rows. Uses walked capital/profit where available,
 * falling back to the naive projection. Returns null if no row has data.
 */
export function computeTotals(
  rows: PlanCalcRow[],
  capitalMap: Map<string, number>,
  trueProfitMap: Map<string, number>,
  depthMap: Map<number, MarketDepthResult>,
): PlanTotals | null {
  const withData = rows.filter((r) => r.proj.weeklyNetProfit != null);
  if (withData.length === 0) return null;

  const lpByCorp = new Map<string, number>();
  const reqItemsCostByCorp = new Map<string, number>();
  withData.forEach((r) => {
    if (r.proj.weeklyLpSpend != null) {
      lpByCorp.set(r.corporationName, (lpByCorp.get(r.corporationName) ?? 0) + r.proj.weeklyLpSpend);
    }
    if (r.offer && r.proj.weeklyRedemptions != null) {
      const wr = r.proj.weeklyRedemptions;
      const itemsCost = walkedRequiredItemsCost(r.offer, wr, depthMap);
      const mfg = r.offer.bpcMaterialCost != null ? r.offer.bpcMaterialCost * wr : 0;
      const logistics = r.offer.logisticsCost * wr;
      reqItemsCostByCorp.set(
        r.corporationName,
        (reqItemsCostByCorp.get(r.corporationName) ?? 0) + itemsCost + mfg + logistics,
      );
    }
  });

  const totalCapital = withData.reduce((s, r) => {
    return s + (capitalMap.get(offerKey(r)) ?? r.proj.weeklyCapitalNeeded ?? 0);
  }, 0);
  const totalProfit = withData.reduce((s, r) => {
    const walkedProfit = trueProfitMap.get(offerKey(r));
    const wr = r.proj.weeklyRedemptions;
    const weeklyProfit = walkedProfit != null && wr != null ? walkedProfit * wr : r.proj.weeklyNetProfit ?? 0;
    return s + weeklyProfit;
  }, 0);
  const roi = totalCapital > 0 ? (totalProfit / totalCapital) * 100 : null;

  return { lpByCorp, reqItemsCostByCorp, totalCapital, totalProfit, roi, partial: withData.length < rows.length };
}
