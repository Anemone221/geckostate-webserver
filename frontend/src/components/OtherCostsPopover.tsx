// OtherCostsPopover.tsx
// Hover breakdown for the "Other Costs" column on the LP store page.
//
// "Other Costs" = required items (tags, exchange items, …) + manufacturing
// materials for BPC offers. This popover lists each piece so you can see
// what you actually need to buy per redemption — and which item has no sell
// orders when the total can't be calculated.

import { createPortal } from 'react-dom';
import { type LpOffer } from '../api/lp';
import { fmtIsk, fmtNum } from '../lib/lpCalc';
import { usePopoverTrigger } from '../hooks/usePopoverTrigger';

interface OtherCostsPopoverProps {
  offer:    LpOffer;
  total:    number | null;   // the value shown in the cell (null = incomplete)
  children: React.ReactNode;
}

export default function OtherCostsPopover({ offer, total, children }: OtherCostsPopoverProps) {
  const {
    hovered, pos, opensUp, triggerRef,
    handleTriggerEnter, handleTriggerLeave,
    cancelClose, scheduleClose,
  } = usePopoverTrigger('left');

  return (
    <div
      ref={triggerRef}
      className="inline-block cursor-help border-b border-dotted border-gray-600"
      onMouseEnter={handleTriggerEnter}
      onMouseLeave={handleTriggerLeave}
    >
      {children}

      {hovered && pos && createPortal(
        <div
          className="fixed z-[9999] w-80 bg-gray-900 border border-gray-600 rounded-lg shadow-xl p-3 text-xs"
          style={{
            top:    opensUp ? undefined : pos.top,
            bottom: opensUp ? window.innerHeight - pos.top : undefined,
            left:   pos.left,
          }}
          onMouseEnter={cancelClose}
          onMouseLeave={scheduleClose}
        >
          <p className="text-gray-200 font-medium mb-2">Other Costs — per redemption</p>

          <div className="space-y-1">
            {offer.requiredItems.length > 0 && (
              <p className="text-gray-400">Required items</p>
            )}
            {offer.requiredItems.map((item) => (
              <div key={item.typeId} className="flex justify-between gap-2 pl-3">
                <span className="text-gray-300 truncate">
                  {item.typeName} ×{fmtNum(item.quantity)}
                  {item.unitPrice !== null && (
                    <span className="text-gray-500"> @ {fmtIsk(item.unitPrice)}</span>
                  )}
                </span>
                {item.totalCost !== null
                  ? <span className="text-gray-200 shrink-0">{fmtIsk(item.totalCost)}</span>
                  : <span className="text-yellow-500 shrink-0">no sell orders</span>}
              </div>
            ))}

            {offer.isBpc && (
              <div className="flex justify-between gap-2">
                <span className="text-gray-400">Manufacturing materials</span>
                {offer.bpcMaterialCost !== null
                  ? <span className="text-gray-200 shrink-0">{fmtIsk(offer.bpcMaterialCost)}</span>
                  : <span className="text-yellow-500 shrink-0">unpriced material(s)</span>}
              </div>
            )}
          </div>

          <div className="border-t border-gray-700 my-2" />
          <div className="flex justify-between text-gray-200 font-medium">
            <span>= Total</span>
            <span>{total !== null ? fmtIsk(total) : '—'}</span>
          </div>
          {total === null && (
            <p className="text-gray-500 mt-1">
              Total can't be calculated until every item above has a price.
            </p>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}
