// blankReasons.test.ts
// Checks that each blank ("—") cell explains the RIGHT reason, following the
// same chain the numbers are calculated in:
//   prices → profit → (+ LP price) true profit → (+ volume) weekly figures

import { describe, it, expect } from 'vitest';
import type { LpOffer, LpMissingData } from '../api/lp';
import {
  marketPriceBlankReason,
  costBlankReason,
  profitBlankReason,
  volumeBlankReason,
  trueProfitBlankReason,
  weeklyBlankReason,
  iskPerLpBlankReason,
} from './blankReasons';

function makeOffer(missing: Partial<LpMissingData> = {}, overrides: Partial<LpOffer> = {}): LpOffer {
  return {
    offerId: 1, typeId: 500, typeName: 'Navy Widget', quantity: 1,
    isBpc: false, bpcTypeId: null, bpcTypeName: null, bpcMaterialCost: null,
    lpCost: 1000, iskCost: 0, requiredItems: [],
    otherCost: 0, logisticsCost: 0, totalCost: 0,
    bestSellPrice: 1, grossSell: 1, afterTaxSell: 1, profit: 1, iskPerLp: 1,
    minSellPrice: 1, weeklyVolume: 1, maxWeeklySellUnits: 1, redemptionsAvailable: null,
    missingData: { noSellOrders: false, unpricedItems: [], noRecentSales: false, volumeWindowDays: 7, ...missing },
    ...overrides,
  };
}

describe('price-related reasons', () => {
  it('names the output item when it has no sell orders', () => {
    const o = makeOffer({ noSellOrders: true });
    expect(marketPriceBlankReason(o)).toContain('No sell orders for Navy Widget');
    expect(profitBlankReason(o)).toContain('Navy Widget');
  });

  it('lists unpriced required items, capped at 3 names', () => {
    const o = makeOffer({ unpricedItems: ['Tag A', 'Tag B', 'Tag C', 'Tag D', 'Tag E'] });
    expect(costBlankReason(o)).toContain('Tag A, Tag B, Tag C and 2 more');
  });

  it('gives both reasons for profit when revenue and costs are both unknown', () => {
    const o = makeOffer({ noSellOrders: true, unpricedItems: ['Tag A'] });
    const reason = profitBlankReason(o);
    expect(reason).toContain('Navy Widget');
    expect(reason).toContain('Tag A');
  });
});

describe('true profit reasons', () => {
  it('asks for the LP purchase price first', () => {
    expect(trueProfitBlankReason(makeOffer({ noSellOrders: true }), null))
      .toContain('LP purchase price');
  });

  it('falls through to the price problem once the LP price is set', () => {
    expect(trueProfitBlankReason(makeOffer({ noSellOrders: true }, { profit: null }), 1500))
      .toContain('No sell orders for Navy Widget');
  });

  it('explains a missing live offer (Planning / Doing pages)', () => {
    expect(trueProfitBlankReason(null, 1500)).toContain('Live offer data');
    expect(iskPerLpBlankReason(null)).toContain('Live offer data');
  });
});

describe('weekly reasons', () => {
  it('blames missing volume when profit is fine', () => {
    const o = makeOffer({ noRecentSales: true });
    expect(weeklyBlankReason(o, 1500)).toContain('No sales of Navy Widget in the last 7 days');
    expect(volumeBlankReason(o)).toContain('last 7 days');
  });

  it('names the chosen volume window and suggests a longer one', () => {
    const short = makeOffer({ noRecentSales: true, volumeWindowDays: 3 });
    expect(volumeBlankReason(short)).toContain('last 3 days');
    expect(volumeBlankReason(short)).toContain('longer volume window');

    const long = makeOffer({ noRecentSales: true, volumeWindowDays: 30 });
    expect(volumeBlankReason(long)).not.toContain('longer volume window');
  });

  it('blames the earlier problem when profit itself is unknown', () => {
    // No volume AND no price: the price problem comes first in the chain
    const o = makeOffer({ noRecentSales: true, noSellOrders: true }, { profit: null });
    expect(weeklyBlankReason(o, 1500)).toContain('No sell orders for Navy Widget');
  });

  it('asks for the LP price before anything else', () => {
    expect(weeklyBlankReason(makeOffer({ noRecentSales: true }), null)).toContain('LP purchase price');
  });
});
