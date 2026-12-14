import { type ColumnDef } from '@tanstack/react-table';
import DataTable from '../components/DataTable';
import ProfitBarChart from '../components/charts/ProfitBarChart';
import CostBreakdownChart from '../components/charts/CostBreakdownChart';
import MarketDepthPopover from '../components/MarketDepthPopover';
import CapitalBreakdownPopover from '../components/CapitalBreakdownPopover';
import ProfitBreakdownPopover from '../components/ProfitBreakdownPopover';
import ExportToolbar from '../components/ExportToolbar';
import { useOfferPlanBoard, offerKey, type OfferPlanRow } from '../hooks/useOfferPlanBoard';
import { fmtIsk, fmtPct, fmtNum } from '../lib/lpCalc';
import BlankCell from '../components/BlankCell';
import VolumeWindowToggle from '../components/VolumeWindowToggle';
import { trueProfitBlankReason, iskPerLpBlankReason, weeklyBlankReason } from '../lib/blankReasons';

// ─── Types ────────────────────────────────────────────────────────────────────

type PlanRow = OfferPlanRow;

// ─── Helper: column header with hover tooltip ─────────────────────────────────

function ColHeader({ label, tip }: { label: string; tip: string }) {
  return (
    <span className="inline-flex items-center gap-1" title={tip}>
      {label}
      <span className="text-gray-500 text-[10px] cursor-help">ⓘ</span>
    </span>
  );
}

// ─── Main component ───────────────────────────────────────────────────────────

export default function Plans() {
  // All data, selection state and calculations are shared with the
  // Currently Doing page — see hooks/useOfferPlanBoard.ts
  const {
    plansLoading, rows, rowsByCorp,
    excludedOffers, toggleOffer,
    collapsedCorps, toggleCollapse,
    excludedCorps, toggleCorp,
    allSelected, selectedRows,
    materials, depthMap, copyMultiBuy, multiBuyCopied, materialsSheet,
    walkedCapitalMap, walkedTrueProfitMap, chartData, totals,
    upsertPlan, deletePlan, hoveredRow, setHoveredRow,
  } = useOfferPlanBoard('planning', 'plans');

  // ─── Columns ──────────────────────────────────────────────────────────────

  const columns: ColumnDef<PlanRow>[] = [
    {
      id: 'multiBuySelect',
      header: '',
      enableSorting: false,
      cell: ({ row }) => {
        const key = offerKey(row.original);
        return (
          <input
            type="checkbox"
            checked={!excludedOffers.has(key)}
            onChange={() => toggleOffer(key)}
            className="accent-indigo-500"
            title="Include/exclude from totals"
          />
        );
      },
    },
    {
      accessorKey: 'typeName',
      header: () => <ColHeader
        label="Item"
        tip="The item you receive (or manufacture, for BPC offers) when you redeem this LP offer. BPC offers require an extra manufacturing step before selling."
      />,
      cell: ({ getValue }) => (
        <span className="text-white font-medium">{getValue<string>()}</span>
      ),
    },
    {
      id: 'trueProfit',
      header: () => <ColHeader
        label="True Profit"
        tip="ISK profit per single redemption after deducting your LP purchase cost (ISK/LP paid × LP cost). Uses walked order book costs for required items. Positive = worth doing."
      />,
      accessorFn: (r) => {
        const key = `${r.corporationId}-${r.offerId}`;
        return walkedTrueProfitMap.get(key) ?? r.proj.trueProfit;
      },
      cell: ({ row, getValue }) => {
        const v = getValue<number | null>();
        if (v == null) return <BlankCell reason={trueProfitBlankReason(row.original.offer, row.original.iskPaid)} />;
        const r = row.original;
        if (!r.offer || r.iskPaid == null) {
          return <span className={v >= 0 ? 'text-green-400' : 'text-red-400'}>{fmtIsk(v)}</span>;
        }
        return (
          <ProfitBreakdownPopover offer={r.offer} iskPaid={r.iskPaid} depthMap={depthMap}>
            <span className={`${v >= 0 ? 'text-green-400' : 'text-red-400'} border-b border-dotted border-gray-600 cursor-default`}>
              {fmtIsk(v)}
            </span>
          </ProfitBreakdownPopover>
        );
      },
    },
    {
      id: 'iskPerLpEarned',
      header: () => <ColHeader
        label="ISK/LP earned"
        tip="ISK earned per LP point after selling the output and paying all non-LP costs (ISK fee, required items, logistics). Green = earns more than your purchase price per LP. Red = losing money on LP."
      />,
      accessorFn: (r) => r.offer?.iskPerLp ?? null,
      cell: ({ row, getValue }) => {
        const v    = getValue<number | null>();
        const paid = row.original.iskPaid;
        if (v == null) return <BlankCell reason={iskPerLpBlankReason(row.original.offer)} />;
        const color = paid != null
          ? (v > paid ? 'text-green-400' : 'text-red-400')
          : 'text-gray-100';
        return <span className={color}>{fmtIsk(v)}</span>;
      },
    },
    {
      id: 'iskPaid',
      header: () => <ColHeader
        label="ISK/LP paid"
        tip="The price you pay per LP point when buying LP from third-party sellers in the player market. Set this on the LP Analysis page or in Settings. This is the key input for all profit calculations."
      />,
      accessorFn: (r) => r.iskPaid,
      cell: ({ getValue }) => {
        const v = getValue<number | null>();
        return v != null
          ? <span className="text-gray-300">{fmtIsk(v)}</span>
          : <span className="text-yellow-500 text-xs">Not set</span>;
      },
    },
    {
      id: 'weeklyRedemptions',
      header: () => <ColHeader
        label="Red./wk"
        tip="Weekly redemptions — how many times you visit the LP store per week to produce enough units to hit your Sell Cap (your volume % of the average market volume over the chosen volume window ÷ units per redemption, rounded up)."
      />,
      accessorFn: (r) => r.proj.weeklyRedemptions,
      cell: ({ row, getValue }) => {
        const v = getValue<number | null>();
        if (v == null) return <BlankCell reason={weeklyBlankReason(row.original.offer, row.original.iskPaid)} />;
        return fmtNum(v);
      },
    },
    {
      id: 'weeklyLpSpend',
      header: () => <ColHeader
        label="LP/wk"
        tip="Total LP points you need to spend at this corporation's store per week to hit your Sell Cap. These LP points must be earned via missions or purchased. Cannot be used at another corporation's store."
      />,
      accessorFn: (r) => r.proj.weeklyLpSpend,
      cell: ({ row, getValue }) => {
        const v = getValue<number | null>();
        if (v == null) return <BlankCell reason={weeklyBlankReason(row.original.offer, row.original.iskPaid)} />;
        return fmtNum(v);
      },
    },
    {
      id: 'weeklyCapital',
      header: () => <ColHeader
        label="Capital/wk"
        tip="Total ISK you need in your wallet per week to run this offer at full pace. Hover for a full cost breakdown with order book data for required items."
      />,
      accessorFn: (r) => {
        const key = `${r.corporationId}-${r.offerId}`;
        return walkedCapitalMap.get(key) ?? r.proj.weeklyCapitalNeeded;
      },
      cell: ({ row, getValue }) => {
        const v = getValue<number | null>();
        const o = row.original.offer;
        if (v == null || !o) return <BlankCell reason={weeklyBlankReason(row.original.offer, row.original.iskPaid)} />;
        return (
          <CapitalBreakdownPopover
            iskPaid={row.original.iskPaid}
            lpCost={o.lpCost}
            iskCost={o.iskCost}
            requiredItems={o.requiredItems}
            bpcMaterialCost={o.bpcMaterialCost}
            logisticsCost={o.logisticsCost}
            weeklyRedemptions={row.original.proj.weeklyRedemptions ?? 0}
          >
            <span className="cursor-help border-b border-dotted border-gray-500">
              {fmtIsk(v)}
            </span>
          </CapitalBreakdownPopover>
        );
      },
    },
    {
      id: 'weeklyNetProfit',
      header: () => <ColHeader
        label="Net Profit/wk"
        tip="Maximum weekly ISK profit if you sell all units your Sell Cap allows. = True Profit per redemption × weekly redemptions. Uses walked order book costs."
      />,
      accessorFn: (r) => {
        const key = `${r.corporationId}-${r.offerId}`;
        const walkedProfit = walkedTrueProfitMap.get(key);
        if (walkedProfit != null && r.proj.weeklyRedemptions != null) {
          return walkedProfit * r.proj.weeklyRedemptions;
        }
        return r.proj.weeklyNetProfit;
      },
      cell: ({ row, getValue }) => {
        const v = getValue<number | null>();
        if (v == null) return <BlankCell reason={weeklyBlankReason(row.original.offer, row.original.iskPaid)} />;
        return <span className={v >= 0 ? 'text-green-400' : 'text-red-400'}>{fmtIsk(v)}</span>;
      },
    },
    {
      id: 'weeklyROI',
      header: () => <ColHeader
        label="ROI%/wk"
        tip="Weekly return on investment: Net Profit/wk ÷ Capital/wk × 100. Higher = more ISK earned per ISK spent. Useful for comparing offers that require very different amounts of capital."
      />,
      accessorFn: (r) => {
        const key = `${r.corporationId}-${r.offerId}`;
        const capital = walkedCapitalMap.get(key) ?? r.proj.weeklyCapitalNeeded;
        const walkedProfit = walkedTrueProfitMap.get(key);
        const wr = r.proj.weeklyRedemptions;
        const profit = walkedProfit != null && wr != null ? walkedProfit * wr : r.proj.weeklyNetProfit;
        if (capital == null || profit == null || capital <= 0) return null;
        return (profit / capital) * 100;
      },
      cell: ({ row, getValue }) => {
        const v = getValue<number | null>();
        if (v == null) return <BlankCell reason={weeklyBlankReason(row.original.offer, row.original.iskPaid)} />;
        return <span className={v >= 0 ? 'text-green-400' : 'text-red-400'}>{fmtPct(v)}</span>;
      },
    },
    {
      id: 'actions',
      header: '',
      enableSorting: false,
      cell: ({ row }) => (
        <div className="flex gap-1">
          <button
            onClick={() => {
              void upsertPlan.mutateAsync({
                corporationId: row.original.corporationId,
                offerId:       row.original.offerId,
                status:        'doing',
              });
            }}
            title="Start doing this offer"
            className="px-2 py-0.5 text-xs rounded bg-gray-700 text-gray-300 hover:bg-green-700 hover:text-white transition-colors"
          >
            Doing →
          </button>
          <button
            onClick={() => {
              void deletePlan.mutateAsync({
                corporationId: row.original.corporationId,
                offerId:       row.original.offerId,
              });
            }}
            title="Remove from planning"
            className="px-2 py-0.5 text-xs rounded bg-gray-700 text-gray-300 hover:bg-red-800 hover:text-white transition-colors"
          >
            Remove
          </button>
        </div>
      ),
    },
  ];

  // ─── Export columns ───────────────────────────────────────────────────────

  const exportColumns = [
    { header: 'Corp',          accessor: (r: PlanRow) => r.corporationName },
    { header: 'Item',          accessor: (r: PlanRow) => r.typeName },
    { header: 'True Profit',   accessor: (r: PlanRow) => r.proj.trueProfit   ?? '' },
    { header: 'ISK/LP earned', accessor: (r: PlanRow) => r.offer?.iskPerLp  ?? '' },
    { header: 'ISK/LP paid',   accessor: (r: PlanRow) => r.iskPaid           ?? '' },
    { header: 'Red./wk',       accessor: (r: PlanRow) => r.proj.weeklyRedemptions    ?? '' },
    { header: 'LP/wk',         accessor: (r: PlanRow) => r.proj.weeklyLpSpend        ?? '' },
    { header: 'Capital/wk',    accessor: (r: PlanRow) => r.proj.weeklyCapitalNeeded  ?? '' },
    { header: 'Net Profit/wk', accessor: (r: PlanRow) => r.proj.weeklyNetProfit      ?? '' },
    { header: 'ROI%/wk',       accessor: (r: PlanRow) => r.proj.weeklyROIPct         ?? '' },
  ];

  // ─── Empty state ──────────────────────────────────────────────────────────

  if (!plansLoading && rows.length === 0) {
    return (
      <div>
        <h1 className="text-2xl font-bold text-white mb-1">Planning</h1>
        <p className="text-gray-400 text-sm mb-6">
          Offers you're considering working.
        </p>
        <p className="text-gray-500 text-sm">
          No planning offers yet. Go to LP Analysis and click <strong className="text-gray-300">Plan</strong> on an offer.
        </p>
      </div>
    );
  }

  // ─── Render ───────────────────────────────────────────────────────────────

  return (
    <div>
      <div className="flex items-center justify-between gap-4 flex-wrap mb-1">
        <h1 className="text-2xl font-bold text-white">Planning</h1>
        <VolumeWindowToggle />
      </div>
      <p className="text-gray-400 text-sm mb-4">
        Offers you're considering. Weekly projections use your configured market volume %.
      </p>

      {chartData.length > 0 && (
        <div className="mb-6 bg-gray-800 rounded p-4">
          <p className="text-xs text-gray-400 mb-2">Top 10 — Profit per Unit</p>
          <ProfitBarChart data={chartData} label="Profit / Unit (ISK)" positive={false} />
        </div>
      )}

      {/* Corp-grouped offer sections */}
      {plansLoading ? (
        <div className="flex justify-center py-8 text-gray-500 text-sm">Loading…</div>
      ) : (
        [...rowsByCorp.entries()].map(([corpId, { corpName, rows: corpRows }]) => {
          const isCollapsed = collapsedCorps.has(corpId);
          const isExcluded  = excludedCorps.has(corpId);

          // Corp-level summary from selected (non-excluded) offers
          const corpActiveRows = corpRows.filter(
            (r) => !isExcluded && !excludedOffers.has(offerKey(r)),
          );
          const corpNetProfit = corpActiveRows.reduce((s, r) => {
            const key = `${r.corporationId}-${r.offerId}`;
            const wp = walkedTrueProfitMap.get(key);
            const wr = r.proj.weeklyRedemptions;
            return s + (wp != null && wr != null ? wp * wr : r.proj.weeklyNetProfit ?? 0);
          }, 0);
          const corpCapital = corpActiveRows.reduce((s, r) => {
            const key = `${r.corporationId}-${r.offerId}`;
            return s + (walkedCapitalMap.get(key) ?? r.proj.weeklyCapitalNeeded ?? 0);
          }, 0);

          return (
            <div key={corpId} className="mb-4">
              {/* ── Corp header bar ── */}
              <div
                className="flex items-center gap-3 px-3 py-2 bg-gray-800 border border-gray-700 rounded-t select-none"
                onDoubleClick={() => toggleCollapse(corpId)}
                title="Double-click to expand/collapse"
              >
                <input
                  type="checkbox"
                  checked={!isExcluded}
                  onDoubleClick={(e) => e.stopPropagation()}
                  onChange={() => toggleCorp(corpId)}
                  className="accent-indigo-500"
                  title={isExcluded ? 'Include in totals' : 'Exclude from totals'}
                />
                <button
                  type="button"
                  onClick={() => toggleCollapse(corpId)}
                  onDoubleClick={(e) => e.stopPropagation()}
                  className="text-gray-400 hover:text-white text-xs px-1 cursor-pointer"
                  title={isCollapsed ? 'Expand' : 'Collapse'}
                >
                  {isCollapsed ? '▶' : '▼'}
                </button>
                <span className="text-white font-medium">{corpName}</span>
                <span className="text-gray-500 text-xs">
                  ({corpRows.length} offer{corpRows.length !== 1 ? 's' : ''})
                </span>
                <div className="ml-auto flex gap-6 text-xs">
                  <span className="text-gray-500">
                    Capital/wk: <span className="text-gray-300">{fmtIsk(corpCapital)}</span>
                  </span>
                  <span className="text-gray-500">
                    Net/wk:{' '}
                    <span className={corpNetProfit >= 0 ? 'text-green-400' : 'text-red-400'}>
                      {fmtIsk(corpNetProfit)}
                    </span>
                  </span>
                </div>
              </div>

              {/* ── Offer rows (collapsed = hidden) ── */}
              {!isCollapsed && (
                <div className={`border border-t-0 border-gray-700 rounded-b overflow-hidden ${isExcluded ? 'opacity-50' : ''}`}>
                  <DataTable
                    columns={columns}
                    data={corpRows}
                    onRowHover={setHoveredRow}
                  />
                </div>
              )}
            </div>
          );
        })
      )}

      {/* 30-day cost breakdown chart for the currently hovered row */}
      {hoveredRow?.offer && (
        <div className="mt-4 bg-gray-800 rounded border border-gray-700 p-4">
          <p className="text-xs text-gray-400 mb-2">
            30-Day Cost Breakdown — {hoveredRow.typeName}
          </p>
          <CostBreakdownChart
            corporationId={hoveredRow.corporationId}
            offerId={hoveredRow.offerId}
            typeName={hoveredRow.typeName}
            isBpc={hoveredRow.offer.isBpc}
          />
        </div>
      )}

      {totals && (
        <div className="flex flex-wrap items-center gap-x-8 gap-y-2 px-4 py-3 bg-gray-800 border border-t-0 border-gray-700 rounded-b text-sm">
          <span className="text-gray-500 text-xs uppercase tracking-wide font-semibold">
            Totals{totals.partial ? ' *' : ''}
            {!allSelected && (
              <span className="text-indigo-400 normal-case font-normal ml-1">
                ({selectedRows.length}/{rows.length} selected)
              </span>
            )}
          </span>
          {[...totals.lpByCorp.entries()].map(([corp, lp]) => {
            const reqCost = totals.reqItemsCostByCorp.get(corp) ?? 0;
            return (
              <div key={corp} className="group relative cursor-default">
                <p className="text-gray-500 text-xs border-b border-dotted border-gray-600">{corp} LP/wk</p>
                <p className="text-gray-200 font-medium">{fmtNum(lp)}</p>
                <div className="hidden group-hover:block absolute bottom-full mb-1 left-0 z-[9999] w-56 bg-gray-900 border border-gray-600 rounded-lg shadow-xl p-2 text-xs">
                  <div className="flex justify-between text-gray-300">
                    <span>Required Items/wk:</span>
                    <span>{fmtIsk(reqCost)}</span>
                  </div>
                </div>
              </div>
            );
          })}
          <div className="w-px self-stretch bg-gray-700" />
          <div>
            <p className="text-gray-500 text-xs">Capital/wk</p>
            <p className="text-gray-200 font-medium">{fmtIsk(totals.totalCapital)}</p>
          </div>
          <div>
            <p className="text-gray-500 text-xs">Net Profit/wk</p>
            <p className={totals.totalProfit >= 0 ? 'text-green-400 font-medium' : 'text-red-400 font-medium'}>
              {fmtIsk(totals.totalProfit)}
            </p>
          </div>
          {totals.roi != null && (
            <div>
              <p className="text-gray-500 text-xs">Combined ROI</p>
              <p className={totals.roi >= 0 ? 'text-green-400 font-medium' : 'text-red-400 font-medium'}>
                {fmtPct(totals.roi)}
              </p>
            </div>
          )}
          {totals.partial && (
            <span className="text-gray-600 text-xs">
              * Rows with missing market data excluded from totals.
            </span>
          )}
        </div>
      )}

      {/* Required Materials section */}
      {(materials.weeklyIskFee > 0 || materials.items.length > 0) && (
        <div className="mt-6 print:break-before-page">
          <div className="flex items-center gap-3 mb-2">
            <h2 className="text-sm font-semibold text-gray-400 uppercase tracking-wide">
              Required Materials — Weekly LP Store Redemptions
              {!allSelected && (
                <span className="ml-2 text-xs text-indigo-400 normal-case font-normal">
                  ({selectedRows.length} of {rows.length} offers selected)
                </span>
              )}
            </h2>
            {materials.items.length > 0 && (
              <button
                onClick={copyMultiBuy}
                className="px-2 py-0.5 text-xs rounded bg-gray-700 text-gray-300 hover:bg-indigo-700 hover:text-white transition-colors"
              >
                {multiBuyCopied ? 'Copied!' : 'Copy Multi-Buy'}
              </button>
            )}
          </div>
          <p className="text-xs text-gray-500 mb-3">
            Items you must hand in at the LP store each week. Does not include manufacturing materials for BPC offers.
          </p>
          <div className="bg-gray-800 rounded border border-gray-700 overflow-hidden">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-700 text-gray-400 text-xs uppercase">
                  <th className="px-3 py-2 text-left">Item</th>
                  <th className="px-3 py-2 text-right">Weekly Qty</th>
                  <th className="px-3 py-2 text-right" title="Weighted average price across all sell orders needed to fill weekly quantity">Avg Price</th>
                  <th className="px-3 py-2 text-right" title="True cost walking the sell order book (not just best price × qty)">Weekly Cost</th>
                </tr>
              </thead>
              <tbody>
                {materials.weeklyIskFee > 0 && (
                  <tr className="border-b border-gray-700/50">
                    <td className="px-3 py-1.5 text-gray-200">ISK Fee (flat)</td>
                    <td className="px-3 py-1.5 text-right text-gray-500">—</td>
                    <td className="px-3 py-1.5 text-right text-gray-500">—</td>
                    <td className="px-3 py-1.5 text-right text-gray-200">{fmtIsk(materials.weeklyIskFee)}</td>
                  </tr>
                )}
                {materials.items.map((mat) => {
                  const depth = depthMap.get(mat.typeId);
                  const avgPrice   = depth && depth.quantityFilled > 0 ? depth.weightedAvgPrice : mat.unitPrice;
                  const weeklyCost = depth ? depth.totalCost : mat.weeklyCost;
                  const insufficient = depth && !depth.fullyFilled;

                  return (
                    <tr key={mat.typeId} className="border-b border-gray-700/50 last:border-0">
                      <td className="px-3 py-1.5 text-gray-200">
                        <MarketDepthPopover
                          typeId={mat.typeId}
                          typeName={mat.typeName}
                          quantity={mat.weeklyQty}
                        >
                          <span className="cursor-help border-b border-dotted border-gray-500">
                            {mat.typeName}
                          </span>
                        </MarketDepthPopover>
                      </td>
                      <td className="px-3 py-1.5 text-right text-gray-300">{fmtNum(mat.weeklyQty)}</td>
                      <td className="px-3 py-1.5 text-right text-gray-300">
                        {avgPrice != null ? fmtIsk(avgPrice) : <BlankCell reason={`No sell orders on the market for ${mat.typeName} right now.`} />}
                      </td>
                      <td className={`px-3 py-1.5 text-right ${insufficient ? 'text-yellow-400' : 'text-gray-300'}`}>
                        {weeklyCost != null ? fmtIsk(weeklyCost) : <BlankCell reason={`No sell orders on the market for ${mat.typeName} right now.`} />}
                        {insufficient && (
                          <span className="ml-1 text-xs" title={`Only ${fmtNum(depth.quantityFilled)} of ${fmtNum(depth.quantityRequested)} available`}>⚠</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <ExportToolbar data={rows} filename="lp-planning" columns={exportColumns} secondSheet={materialsSheet} />
    </div>
  );
}
