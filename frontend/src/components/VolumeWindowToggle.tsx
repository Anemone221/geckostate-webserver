// VolumeWindowToggle.tsx
// A 30d / 7d / 3d button group that picks how many days of market history are
// averaged to estimate an item's daily trading volume. That volume drives
// Weekly Volume, Sell Cap/wk, Red./wk and every weekly projection.
//
// Why: during an in-game event, demand for some items jumps or collapses in a
// few days. A 30-day average hides that; a 3-day average shows it right away
// (at the cost of being noisier). Prices are always live and aren't affected.
//
// The choice is a per-character setting saved on the server, so the LP Analysis,
// Planning and Currently Doing pages all use (and show) the same window.

import {
  useSettings, useUpdateSettings,
  VOLUME_WINDOW_OPTIONS, DEFAULT_VOLUME_WINDOW_DAYS, type VolumeWindowDays,
} from '../api/settings';

const HINTS: Record<VolumeWindowDays, string> = {
  30: 'Smooth — best in normal markets, slow to notice events',
  7:  'Balanced (default)',
  3:  'Reactive — tracks in-game events, but noisier',
};

export default function VolumeWindowToggle() {
  const { data: settings } = useSettings();
  const update = useUpdateSettings();

  // While a change is saving, show the new choice immediately
  const current: VolumeWindowDays =
    update.isPending && update.variables?.volumeWindowDays !== undefined
      ? update.variables.volumeWindowDays
      : settings?.volumeWindowDays ?? DEFAULT_VOLUME_WINDOW_DAYS;

  return (
    <div
      className="flex items-center gap-2 text-xs"
      title="How many days of market history are averaged to estimate daily trading volume (Sell Cap, Red./wk and weekly projections). Use 3d during in-game events that suddenly change demand. Prices are always live."
    >
      <span className="text-gray-400">Volume avg:</span>
      <div className="inline-flex rounded border border-gray-600 overflow-hidden">
        {VOLUME_WINDOW_OPTIONS.map((days) => {
          const active = days === current;
          return (
            <button
              key={days}
              type="button"
              disabled={!settings || update.isPending}
              title={HINTS[days]}
              aria-pressed={active}
              onClick={() => { if (!active) update.mutate({ volumeWindowDays: days }); }}
              className={`px-2 py-0.5 border-l border-gray-600 first:border-l-0 disabled:cursor-wait ${
                active
                  ? 'bg-indigo-600 text-white'
                  : 'bg-gray-800 text-gray-300 hover:bg-gray-700'
              }`}
            >
              {days}d
            </button>
          );
        })}
      </div>
      {current !== DEFAULT_VOLUME_WINDOW_DAYS && (
        <span className="text-amber-400">{current === 3 ? 'event mode' : 'long-term'}</span>
      )}
      {update.isError && <span className="text-red-400">Couldn't save</span>}
    </div>
  );
}
