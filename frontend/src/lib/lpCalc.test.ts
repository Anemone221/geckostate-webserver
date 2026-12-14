// lpCalc.test.ts
// Unit tests for the LP profit math used by the LP Analysis, Planning and
// Currently Doing pages. These are pure functions, so each test is just
// "given these numbers, expect those numbers" — every expected value is worked
// out by hand in a comment so the math can be checked by reading it.
//
// Run with: npm test  (from frontend/)

import { describe, it, expect } from 'vitest';
import type { LpOffer, LpRequiredItem } from '../api/lp';
import type { MarketDepthResult } from '../api/marketDepth';
import {
  calcWeekly,
  walkedRequiredItemsCost,
  aggregateMaterials,
  computeWalkedCosts,
  buildProfitChartData,
  computeTotals,
  offerKey,
  type PlanCalcRow,
  type WeeklyProjection,
} from './lpCalc';

// ─── Test data builders ───────────────────────────────────────────────────────

function makeItem(overrides: Partial<LpRequiredItem> = {}): LpRequiredItem {
  return { typeId: 1, typeName: 'Item', quantity: 1, unitPrice: 100, totalCost: null, ...overrides };
}

function makeOffer(overrides: Partial<LpOffer> = {}): LpOffer {
  return {
    offerId: 1, typeId: 500, typeName: 'Output', quantity: 1,
    isBpc: false, bpcTypeId: null, bpcTypeName: null, bpcMaterialCost: null,
    lpCost: 1000, iskCost: 500_000, requiredItems: [],
    otherCost: null, logisticsCost: 0, totalCost: 2_000_000,
    bestSellPrice: null, grossSell: null, afterTaxSell: 3_000_000,
    profit: 1_000_000, iskPerLp: null, minSellPrice: null,
    weeklyVolume: null, maxWeeklySellUnits: 10, redemptionsAvailable: null,
    missingData: { noSellOrders: false, unpricedItems: [], noRecentSales: false, volumeWindowDays: 7 },
    ...overrides,
  };
}

const NULL_PROJ: WeeklyProjection = {
  trueProfit: null, weeklyRedemptions: null, weeklyLpSpend: null,
  weeklyLpPurchaseCost: null, weeklyIskCost: null,
  weeklyCapitalNeeded: null, weeklyNetProfit: null, weeklyROIPct: null,
};

function makeRow(overrides: Partial<PlanCalcRow> = {}, proj: Partial<WeeklyProjection> = {}): PlanCalcRow {
  return {
    corporationId: 1000, corporationName: 'Corp A', offerId: 1, typeName: 'Output',
    offer: makeOffer(), iskPaid: 1500,
    ...overrides,
    proj: { ...NULL_PROJ, ...proj },
  };
}

function makeDepth(typeId: number, quantityRequested: number, totalCost: number): MarketDepthResult {
  return {
    typeId, regionId: 10000002, quantityRequested, quantityFilled: quantityRequested,
    totalCost, weightedAvgPrice: totalCost / quantityRequested, fullyFilled: true, steps: [],
  };
}

// ─── calcWeekly ───────────────────────────────────────────────────────────────

describe('calcWeekly', () => {
  it('returns all nulls when the LP purchase price is not set', () => {
    expect(calcWeekly(makeOffer(), null)).toEqual(NULL_PROJ);
  });

  it('returns all nulls when profit is unknown (missing prices)', () => {
    expect(calcWeekly(makeOffer({ profit: null, totalCost: null }), 1500)).toEqual(NULL_PROJ);
  });

  it('keeps true profit when only trading volume is missing', () => {
    // Per-redemption profit doesn't depend on volume — only the weekly figures do
    expect(calcWeekly(makeOffer({ maxWeeklySellUnits: null }), 1500)).toEqual({
      ...NULL_PROJ,
      trueProfit: 1_000_000,
    });
  });

  it('projects a week of redemptions', () => {
    // 10 units sellable/week, 1 unit per redemption → 10 redemptions
    // LP: 10 × 1000 = 10,000   LP cost: 10,000 × 1500 = 15M
    // capital: 10 × totalCost 2M = 20M   profit: 10 × 1M = 10M   ROI: 50%
    expect(calcWeekly(makeOffer(), 1500)).toEqual({
      trueProfit:           1_000_000,
      weeklyRedemptions:    10,
      weeklyLpSpend:        10_000,
      weeklyLpPurchaseCost: 15_000_000,
      weeklyIskCost:        20_000_000,
      weeklyCapitalNeeded:  20_000_000,
      weeklyNetProfit:      10_000_000,
      weeklyROIPct:         50,
    });
  });

  it('rounds redemptions UP when the offer gives several units', () => {
    // 10 sellable ÷ 3 per redemption = 3.33 → 4 redemptions
    expect(calcWeekly(makeOffer({ quantity: 3 }), 1500).weeklyRedemptions).toBe(4);
  });
});

// ─── walkedRequiredItemsCost ──────────────────────────────────────────────────

describe('walkedRequiredItemsCost', () => {
  const offer = makeOffer({
    requiredItems: [
      makeItem({ typeId: 1, quantity: 2, unitPrice: 100 }),
      makeItem({ typeId: 2, quantity: 1, unitPrice: 50 }),
    ],
  });

  it("charges this offer its proportional share of the walked order book", () => {
    // Item 1: 2 × 5 redemptions = 10 units. Depth was walked for 20 units
    // (other offers need it too) costing 3000 → our share 10/20 × 3000 = 1500.
    // Item 2: no depth data → falls back to 50 × 5 = 250.
    const depth = new Map([[1, makeDepth(1, 20, 3000)]]);
    expect(walkedRequiredItemsCost(offer, 5, depth)).toBe(1750);
  });

  it('falls back to unit price when depth requested quantity is 0', () => {
    // 2×5×100 + 1×5×50 = 1000 + 250
    const depth = new Map([[1, makeDepth(1, 0, 999)]]);
    expect(walkedRequiredItemsCost(offer, 5, depth)).toBe(1250);
  });
});

// ─── aggregateMaterials ───────────────────────────────────────────────────────

describe('aggregateMaterials', () => {
  it('merges shared items across offers, sums the ISK fee and sorts by name', () => {
    const rows = [
      makeRow(
        { offerId: 1, offer: makeOffer({ iskCost: 500_000, requiredItems: [
          makeItem({ typeId: 1, typeName: 'Zeta Tags', quantity: 2, unitPrice: 100 }),
        ] }) },
        { weeklyRedemptions: 5 },
      ),
      makeRow(
        { offerId: 2, offer: makeOffer({ iskCost: 0, requiredItems: [
          makeItem({ typeId: 1, typeName: 'Zeta Tags', quantity: 3, unitPrice: 100 }),
          makeItem({ typeId: 2, typeName: 'Alpha Parts', quantity: 1, unitPrice: null }),
        ] }) },
        { weeklyRedemptions: 2 },
      ),
    ];

    const result = aggregateMaterials(rows);

    // ISK fee: 500k × 5 + 0 × 2 = 2.5M
    expect(result.weeklyIskFee).toBe(2_500_000);
    expect(result.items).toEqual([
      // Alpha: 1 × 2 = 2 units, no price → no cost
      { typeId: 2, typeName: 'Alpha Parts', weeklyQty: 2, unitPrice: null, weeklyCost: null },
      // Zeta: 2×5 + 3×2 = 16 units × 100
      { typeId: 1, typeName: 'Zeta Tags', weeklyQty: 16, unitPrice: 100, weeklyCost: 1600 },
    ]);
  });

  it('skips rows with no offer or no weekly redemptions', () => {
    const rows = [
      makeRow({ offer: null }, { weeklyRedemptions: 5 }),
      makeRow({ offer: makeOffer({ requiredItems: [makeItem()] }) }, { weeklyRedemptions: null }),
    ];
    expect(aggregateMaterials(rows)).toEqual({ weeklyIskFee: 0, items: [] });
  });
});

// ─── computeWalkedCosts ───────────────────────────────────────────────────────

describe('computeWalkedCosts', () => {
  // One offer: 1000 LP + 500k ISK + 2× item 1, 10k logistics, sells for 3M after tax.
  // LP bought at 1500 ISK/LP, redeemed 5×/week. Item 1 walked at 150/unit.
  const offer = makeOffer({
    lpCost: 1000, iskCost: 500_000, logisticsCost: 10_000, afterTaxSell: 3_000_000,
    requiredItems: [makeItem({ typeId: 1, quantity: 2, unitPrice: 100 })],
  });
  const depth = new Map([[1, makeDepth(1, 10, 1500)]]);

  it('computes weekly capital and per-redemption true profit with walked prices', () => {
    const row = makeRow({ offer, iskPaid: 1500 }, { weeklyRedemptions: 5 });
    const { capitalMap, trueProfitMap } = computeWalkedCosts([row], depth);

    // Capital: LP 1500×1000×5 = 7.5M + fee 500k×5 = 2.5M + items 1500 + logistics 50k
    expect(capitalMap.get(offerKey(row))).toBe(10_051_500);
    // Per redemption: cost 500k + 1500/5 + 10k = 510,300 → profit 3M − 510,300
    // = 2,489,700, minus LP 1000 × 1500 = 989,700
    expect(trueProfitMap.get(offerKey(row))).toBe(989_700);
  });

  it('includes BPC manufacturing cost', () => {
    const bpc = { ...offer, bpcMaterialCost: 200_000 };
    const row = makeRow({ offer: bpc, iskPaid: 1500 }, { weeklyRedemptions: 5 });
    const { capitalMap, trueProfitMap } = computeWalkedCosts([row], depth);

    expect(capitalMap.get(offerKey(row))).toBe(10_051_500 + 200_000 * 5);
    expect(trueProfitMap.get(offerKey(row))).toBe(989_700 - 200_000);
  });

  it('skips rows missing an LP rate, redemptions or sell price', () => {
    const rows = [
      makeRow({ offerId: 1, offer, iskPaid: null }, { weeklyRedemptions: 5 }),
      makeRow({ offerId: 2, offer }, { weeklyRedemptions: null }),
      makeRow({ offerId: 3, offer: { ...offer, afterTaxSell: null } }, { weeklyRedemptions: 5 }),
    ];
    const { capitalMap, trueProfitMap } = computeWalkedCosts(rows, depth);
    expect(capitalMap.size).toBe(0);
    expect(trueProfitMap.size).toBe(0);
  });
});

// ─── buildProfitChartData ─────────────────────────────────────────────────────

describe('buildProfitChartData', () => {
  it('uses walked profit per unit, falls back to projection, drops rows without an offer', () => {
    const walked   = makeRow({ offerId: 1, typeName: 'Walked', offer: makeOffer({ quantity: 10 }) });
    const fallback = makeRow({ offerId: 2, typeName: 'Fallback' }, { trueProfit: 500 });
    const noOffer  = makeRow({ offerId: 3, offer: null }, { trueProfit: 999 });
    const trueProfitMap = new Map([[offerKey(walked), 989_700]]);

    expect(buildProfitChartData([walked, fallback, noOffer], trueProfitMap)).toEqual([
      { name: 'Walked',   value: 98_970 },   // 989,700 ÷ 10 units
      { name: 'Fallback', value: 500 },
    ]);
  });
});

// ─── computeTotals ────────────────────────────────────────────────────────────

describe('computeTotals', () => {
  it('returns null when no row has projection data', () => {
    expect(computeTotals([makeRow()], new Map(), new Map(), new Map())).toBeNull();
  });

  it('sums walked capital/profit, groups LP and item costs by corp, flags partial data', () => {
    const offerA = makeOffer({
      logisticsCost: 10_000,
      requiredItems: [makeItem({ typeId: 1, quantity: 2 })],
    });
    // Corp A row — has walked numbers
    const rowA = makeRow(
      { offerId: 1, corporationName: 'Corp A', offer: offerA },
      { weeklyRedemptions: 5, weeklyLpSpend: 5000, weeklyNetProfit: 1 },
    );
    // Corp B row — no walked numbers, uses its projection
    const rowB = makeRow(
      { offerId: 2, corporationName: 'Corp B', offer: makeOffer() },
      { weeklyRedemptions: 2, weeklyLpSpend: 2000, weeklyNetProfit: 200_000, weeklyCapitalNeeded: 1_000_000 },
    );
    // No projection at all → excluded, makes the totals "partial"
    const rowC = makeRow({ offerId: 3 });

    const capitalMap    = new Map([[offerKey(rowA), 10_051_500]]);
    const trueProfitMap = new Map([[offerKey(rowA), 989_700]]);
    const depth         = new Map([[1, makeDepth(1, 10, 1500)]]);

    const t = computeTotals([rowA, rowB, rowC], capitalMap, trueProfitMap, depth)!;

    // Capital: 10,051,500 (walked) + 1,000,000 (projection)
    expect(t.totalCapital).toBe(11_051_500);
    // Profit: 989,700 × 5 (walked) + 200,000 (projection)
    expect(t.totalProfit).toBe(5_148_500);
    expect(t.roi).toBeCloseTo((5_148_500 / 11_051_500) * 100, 10);
    expect(t.lpByCorp).toEqual(new Map([['Corp A', 5000], ['Corp B', 2000]]));
    // Corp A: walked items 10/10 × 1500 + logistics 10k × 5. Corp B: nothing.
    expect(t.reqItemsCostByCorp).toEqual(new Map([['Corp A', 51_500], ['Corp B', 0]]));
    expect(t.partial).toBe(true);
  });
});
