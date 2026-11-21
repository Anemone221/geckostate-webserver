// useOfferPlanBoard.ts
// All the data + calculations behind the "Planning" and "Currently Doing" pages.
//
// Both pages show the same thing — tracked LP offers grouped by corp, with
// weekly projections, required-materials aggregation, order-book-walked costs
// and totals — just for a different plan status. This hook holds that shared
// logic so a fix only has to be made once; each page keeps its own table
// columns and layout.
//
// Pipeline:
//   offer plans (status) ─┬─► LP analysis per corp ─► rows (plan + live offer + projection)
//   LP rates (ISK/LP) ────┘                              │
//                                user selection ─► selectedRows ─► required materials
//                                                                    │
//                                       order book depth per item ◄──┘
//                                                │
//                     walked capital / walked true profit per row ─► chart data, totals

import { useMemo, useState, useCallback } from 'react';
import { useQueries } from '@tanstack/react-query';
import { type SheetData } from '../components/ExportToolbar';
import {
  useOfferPlans, useUpsertOfferPlan, useDeleteOfferPlan, type OfferPlan,
} from '../api/offerPlans';
import { useLpRates, type LpOffer } from '../api/lp';
import { apiFetch } from '../api/client';
import { type MarketDepthResult } from '../api/marketDepth';
import {
  calcWeekly, aggregateMaterials, computeWalkedCosts, buildProfitChartData, computeTotals,
  offerKey, type WeeklyProjection,
} from '../lib/lpCalc';
import { STALE_TIME_DEFAULT, FEEDBACK_TIMEOUT_MS } from '../lib/constants';
import { usePersistedSet } from './usePersistedSet';

// ─── Types ────────────────────────────────────────────────────────────────────

const EMPTY_PROJ: WeeklyProjection = {
  trueProfit: null, weeklyRedemptions: null, weeklyLpSpend: null,
  weeklyLpPurchaseCost: null, weeklyIskCost: null,
  weeklyCapitalNeeded: null, weeklyNetProfit: null, weeklyROIPct: null,
};

/** A tracked offer plan merged with its live offer data and projections. */
export interface OfferPlanRow extends OfferPlan {
  offer:   LpOffer | null;
  iskPaid: number | null;
  proj:    WeeklyProjection;
}

// Re-exported so pages can import everything plan-related from this module
export { offerKey, type MaterialRow } from '../lib/lpCalc';

// ─── Hook ─────────────────────────────────────────────────────────────────────

/**
 * @param status        Which plans to show ('planning' or 'doing')
 * @param storagePrefix Prefix for localStorage keys (keeps each page's
 *                      collapsed/excluded selections separate)
 */
export function useOfferPlanBoard(status: 'planning' | 'doing', storagePrefix: string) {
  const { data: plans, isLoading: plansLoading } = useOfferPlans(status);
  const { data: rates }                           = useLpRates();
  const upsertPlan = useUpsertOfferPlan();
  const deletePlan = useDeleteOfferPlan();
  const [hoveredRow, setHoveredRow] = useState<OfferPlanRow | null>(null);
  const [multiBuyCopied, setMultiBuyCopied] = useState(false);

  // User selections, remembered across page reloads
  const [excludedOffers, toggleOffer]    = usePersistedSet<string>(`${storagePrefix}-excludedOffers`);
  const [collapsedCorps, toggleCollapse] = usePersistedSet<number>(`${storagePrefix}-collapsedCorps`);
  const [excludedCorps, toggleCorp]      = usePersistedSet<number>(`${storagePrefix}-excludedCorps`);

  // Unique corp IDs present in the list
  const corpIds = useMemo(
    () => [...new Set((plans ?? []).map((p) => p.corporationId))],
    [plans],
  );

  // Parallel LP analysis queries — one per unique corp
  const analysisResults = useQueries({
    queries: corpIds.map((id) => ({
      queryKey: ['lp', 'analysis', id] as const,
      queryFn:  () => apiFetch<LpOffer[]>(`/api/lp/${id}`),
    })),
  });

  const rateMap = useMemo(
    () => new Map((rates ?? []).map((r) => [r.corporationId, r.iskPerLp])),
    [rates],
  );

  // Index analysis results by corporationId for fast lookup
  const offersByCorp = useMemo(() => {
    const map = new Map<number, LpOffer[]>();
    corpIds.forEach((id, i) => {
      const d = analysisResults[i]?.data;
      if (d) map.set(id, d);
    });
    return map;
  }, [corpIds, analysisResults]);

  // Merge plan records with live offer data and computed projections
  const rows: OfferPlanRow[] = useMemo(() => {
    if (!plans) return [];
    return plans.map((plan) => {
      const offerList = offersByCorp.get(plan.corporationId) ?? [];
      const offer     = offerList.find((o) => o.offerId === plan.offerId) ?? null;
      const iskPaid   = rateMap.get(plan.corporationId) ?? null;
      const proj      = offer ? calcWeekly(offer, iskPaid) : EMPTY_PROJ;
      return { ...plan, offer, iskPaid, proj };
    });
  }, [plans, offersByCorp, rateMap]);

  // ─── Corp grouping ───────────────────────────────────────────────────────

  const rowsByCorp = useMemo(() => {
    const map = new Map<number, { corpName: string; rows: OfferPlanRow[] }>();
    for (const r of rows) {
      if (!map.has(r.corporationId)) {
        map.set(r.corporationId, { corpName: r.corporationName, rows: [] });
      }
      map.get(r.corporationId)!.rows.push(r);
    }
    return map;
  }, [rows]);

  // ─── Multi-buy selection ─────────────────────────────────────────────────
  // By default all offers are included. Users can uncheck rows (or whole
  // corps) to exclude them from the Required Materials aggregation, totals
  // and Copy Multi-Buy.

  const allSelected = excludedOffers.size === 0 && excludedCorps.size === 0;

  const selectedRows = useMemo(
    () => rows.filter((r) =>
      !excludedCorps.has(r.corporationId) && !excludedOffers.has(offerKey(r))
    ),
    [rows, excludedCorps, excludedOffers],
  );

  // ─── Required materials ───────────────────────────────────────────────────
  // Aggregates LP store redemption requirements (ISK fee + required items) across
  // selected rows. Does NOT include BPC manufacturing materials — only what you
  // hand over at the LP store counter each week.

  const materials = useMemo(() => aggregateMaterials(selectedRows), [selectedRows]);

  // ─── Order book depth for each required item ─────────────────────────────
  // Fetches how much you'd ACTUALLY pay to buy the weekly quantity of each item,
  // walking sell orders from cheapest up. Uses parallel queries (one per item).

  const depthResults = useQueries({
    queries: materials.items.map((m) => ({
      queryKey: ['market-depth', m.typeId, m.weeklyQty] as const,
      queryFn:  () => apiFetch<MarketDepthResult>(
        `/api/market-depth/${m.typeId}?quantity=${m.weeklyQty}`,
      ),
      staleTime: STALE_TIME_DEFAULT,
      enabled:   m.weeklyQty > 0,
    })),
  });

  const depthMap = useMemo(() => {
    const map = new Map<number, MarketDepthResult>();
    materials.items.forEach((m, i) => {
      const d = depthResults[i]?.data;
      if (d) map.set(m.typeId, d);
    });
    return map;
  }, [materials.items, depthResults]);

  // Copy materials in EVE multi-buy format (tab-separated name + quantity)
  const copyMultiBuy = useCallback(() => {
    const text = materials.items
      .map((m) => `${m.typeName}\t${m.weeklyQty}`)
      .join('\n');
    void navigator.clipboard.writeText(text).then(() => {
      setMultiBuyCopied(true);
      setTimeout(() => setMultiBuyCopied(false), FEEDBACK_TIMEOUT_MS);
    });
  }, [materials.items]);

  // Export data for the second sheet / CSV section
  const materialsSheet: SheetData = {
    name: 'Required Materials',
    rows: [
      ...(materials.weeklyIskFee > 0
        ? [{ Item: 'ISK Fee (flat)', 'Weekly Qty': '', 'Avg Price': '', 'Weekly Cost': materials.weeklyIskFee }]
        : []),
      ...materials.items.map((m) => {
        const depth = depthMap.get(m.typeId);
        return {
          Item:          m.typeName,
          'Weekly Qty':  m.weeklyQty,
          'Avg Price':   depth?.weightedAvgPrice ?? m.unitPrice ?? '',
          'Weekly Cost': depth?.totalCost ?? m.weeklyCost ?? '',
        };
      }),
    ],
  };

  // ─── Walked costs per row ────────────────────────────────────────────────
  // Replaces the naive weeklyCapitalNeeded (which uses bestSellPrice for required
  // items) with the actual order-book-walked cost from depthMap. Both capital
  // and true profit use the same walked required-items cost.

  const { capitalMap: walkedCapitalMap, trueProfitMap: walkedTrueProfitMap } = useMemo(
    () => computeWalkedCosts(rows, depthMap),
    [rows, depthMap],
  );

  // ─── Chart data ───────────────────────────────────────────────────────────

  const chartData = buildProfitChartData(selectedRows, walkedTrueProfitMap);

  // ─── Totals ───────────────────────────────────────────────────────────────

  const totals = useMemo(
    () => computeTotals(selectedRows, walkedCapitalMap, walkedTrueProfitMap, depthMap),
    [selectedRows, walkedCapitalMap, walkedTrueProfitMap, depthMap],
  );

  return {
    // data
    plans, plansLoading, rateMap, rows, rowsByCorp,
    // selection state
    excludedOffers, toggleOffer,
    collapsedCorps, toggleCollapse,
    excludedCorps, toggleCorp,
    allSelected, selectedRows,
    // materials
    materials, depthMap, copyMultiBuy, multiBuyCopied, materialsSheet,
    // walked costs, chart, totals
    walkedCapitalMap, walkedTrueProfitMap, chartData, totals,
    // mutations + hover state
    upsertPlan, deletePlan, hoveredRow, setHoveredRow,
  };
}
