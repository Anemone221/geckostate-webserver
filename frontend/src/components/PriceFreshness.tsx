// PriceFreshness.tsx
// Shows how old the market prices behind every profit number are.
//
//   <PriceFreshnessBadge>  — small always-visible line in the sidebar
//   <PriceFreshnessBanner> — loud warning above the page when prices are stale
//
// Why: the market sync once stopped for weeks and nothing on screen said so,
// so weeks-old prices were trusted as live. Stale prices must never be silent.

import { useEffect, useState } from 'react';
import { type MarketFreshness } from '../api/sync';

/** "just now", "12 min", "3 h 05 min", "23 days" */
export function formatAge(fromIso: string, now: number = Date.now()): string {
  const minutes = Math.max(0, Math.floor((now - Date.parse(fromIso)) / 60_000));
  if (minutes < 1)  return 'just now';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48)   return `${hours} h ${String(minutes % 60).padStart(2, '0')} min`;
  return `${Math.floor(hours / 24)} days`;
}

/** Re-render once a minute so "x min ago" keeps counting between polls. */
function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

function isStale(f: MarketFreshness, now: number): boolean {
  if (!f.pricesAsOf) return true;
  return now - Date.parse(f.pricesAsOf) > f.staleAfterMinutes * 60_000;
}

/** Plain-English description of the last error, if runs are failing. */
function failureText(f: MarketFreshness): string | null {
  if (f.consecutiveFailures === 0 || !f.lastError) return null;
  const runs = f.consecutiveFailures === 1 ? 'The last sync' : `The last ${f.consecutiveFailures} syncs`;
  return `${runs} failed: ${f.lastError}`;
}

export function PriceFreshnessBadge({ freshness }: { freshness: MarketFreshness | undefined }) {
  const now = useNow();
  if (!freshness) return null;

  const stale = isStale(freshness, now);
  const failure = failureText(freshness);
  const asOf = freshness.pricesAsOf ? new Date(freshness.pricesAsOf) : null;

  const tooltip = [
    asOf ? `Prices last confirmed against ESI at ${asOf.toLocaleString()}` : 'Market prices have never been synced',
    freshness.lastAttemptAt ? `Last sync attempt: ${new Date(freshness.lastAttemptAt).toLocaleString()}` : null,
    failure,
  ].filter(Boolean).join('\n');

  return (
    <div
      title={tooltip}
      className={[
        'flex items-center gap-2 rounded px-2 py-1.5 text-[11px] border',
        stale
          ? 'border-red-700/70 bg-red-900/30 text-red-200'
          : failure
            ? 'border-amber-700/60 bg-amber-900/20 text-amber-200'
            : 'border-gray-700 text-gray-400',
      ].join(' ')}
    >
      <span
        className={[
          'inline-block w-2 h-2 rounded-full shrink-0',
          stale ? 'bg-red-500' : failure ? 'bg-amber-400' : 'bg-green-500',
        ].join(' ')}
      />
      <span className="leading-tight">
        {asOf ? (
          <>
            Prices as of {asOf.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
            <br />
            <span className="opacity-75">{formatAge(freshness.pricesAsOf!, now)} ago</span>
          </>
        ) : 'No market prices yet'}
      </span>
    </div>
  );
}

export function PriceFreshnessBanner({ freshness }: { freshness: MarketFreshness | undefined }) {
  const now = useNow();
  if (!freshness || !isStale(freshness, now)) return null;

  const failure = failureText(freshness);

  return (
    <div className="mb-4 rounded border border-red-700 bg-red-900/40 px-4 py-2 text-sm text-red-200">
      <p className="font-medium">
        {freshness.pricesAsOf
          ? `Market prices are ${formatAge(freshness.pricesAsOf, now)} old (last updated ${new Date(freshness.pricesAsOf).toLocaleString()}).`
          : 'Market prices have not been synced yet.'}
        {' '}Profit figures below may be badly wrong.
      </p>
      {failure && <p className="mt-1 text-xs text-red-300 break-words">{failure}</p>}
    </div>
  );
}
