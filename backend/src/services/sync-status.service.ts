// sync-status.service.ts
// Records how each background sync went, and reports how fresh the market
// prices are so the UI can warn when they're stale.

import { SyncStatus } from '../models/sync-status.model';
import { MarketOrder } from '../models/market-order.model';
import { MARKET_DATA_STALE_MINUTES } from '../constants';

/** Key used for a region's market order sync. */
export const marketSyncKey = (regionId: number) => `market-orders:${regionId}`;

export interface RunStats {
  durationMs:  number;
  rowsWritten: number;
  pagesTotal:  number;
  pagesFailed: number;
}

/** A run is starting. */
export async function recordSyncAttempt(key: string): Promise<void> {
  await SyncStatus.updateOne({ key }, { $set: { lastAttemptAt: new Date() } }, { upsert: true });
}

/**
 * The database is confirmed to match ESI.
 * `stats` is omitted when ESI said "unchanged" (nothing was rewritten).
 */
export async function recordSyncSuccess(key: string, stats?: RunStats): Promise<void> {
  const now = new Date();
  const set: Record<string, unknown> = {
    lastSuccessAt: now,
    lastError: null,
    lastErrorAt: null,
    consecutiveFailures: 0,
  };
  if (stats) {
    set['lastFullSyncAt']  = now;
    set['lastDurationMs']  = stats.durationMs;
    set['lastRowsWritten'] = stats.rowsWritten;
    set['lastPagesTotal']  = stats.pagesTotal;
    set['lastPagesFailed'] = stats.pagesFailed;
  }
  await SyncStatus.updateOne({ key }, { $set: set }, { upsert: true });
}

/** The run failed, or only partly succeeded. "Prices as of" does NOT move forward. */
export async function recordSyncFailure(key: string, message: string, stats?: RunStats): Promise<void> {
  const set: Record<string, unknown> = { lastError: message, lastErrorAt: new Date() };
  if (stats) {
    set['lastDurationMs']  = stats.durationMs;
    set['lastRowsWritten'] = stats.rowsWritten;
    set['lastPagesTotal']  = stats.pagesTotal;
    set['lastPagesFailed'] = stats.pagesFailed;
  }
  await SyncStatus.updateOne(
    { key },
    { $set: set, $inc: { consecutiveFailures: 1 } },
    { upsert: true },
  );
}

// ─── Freshness report (for GET /api/sync/status) ──────────────────────────────

export type FreshnessState = 'fresh' | 'stale' | 'never';

export interface MarketFreshness {
  regionId:            number;
  /** When prices were last confirmed current (ISO string), or null if never */
  pricesAsOf:          string | null;
  ageMinutes:          number | null;
  state:               FreshnessState;
  staleAfterMinutes:   number;
  lastAttemptAt:       string | null;
  lastError:           string | null;
  lastErrorAt:         string | null;
  consecutiveFailures: number;
  lastPagesTotal:      number | null;
  lastPagesFailed:     number | null;
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export async function getMarketFreshness(regionId: number): Promise<MarketFreshness> {
  const status = await SyncStatus.findOne({ key: marketSyncKey(regionId) }).lean();

  let pricesAsOf = status?.lastSuccessAt ?? null;

  // Databases from before sync tracking existed have orders but no status
  // record yet: fall back to the newest order's fetch time so the age is
  // still honest until the first tracked sync succeeds.
  if (!pricesAsOf) {
    const newest = await MarketOrder.findOne({ regionId }, { snapshotTime: 1 })
      .sort({ snapshotTime: -1 })
      .lean();
    pricesAsOf = newest?.snapshotTime ?? null;
  }

  const ageMinutes = pricesAsOf
    ? Math.max(0, Math.floor((Date.now() - pricesAsOf.getTime()) / 60_000))
    : null;

  const state: FreshnessState =
    ageMinutes === null ? 'never'
      : ageMinutes > MARKET_DATA_STALE_MINUTES ? 'stale'
        : 'fresh';

  return {
    regionId,
    pricesAsOf:          iso(pricesAsOf),
    ageMinutes,
    state,
    staleAfterMinutes:   MARKET_DATA_STALE_MINUTES,
    lastAttemptAt:       iso(status?.lastAttemptAt),
    lastError:           status?.lastError ?? null,
    lastErrorAt:         iso(status?.lastErrorAt),
    consecutiveFailures: status?.consecutiveFailures ?? 0,
    lastPagesTotal:      status?.lastPagesTotal ?? null,
    lastPagesFailed:     status?.lastPagesFailed ?? null,
  };
}
