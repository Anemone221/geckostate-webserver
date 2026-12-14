// market-sync.job.ts
// Cron job that refreshes the market_orders collection from ESI every 15 minutes.
//
// ESI market orders update roughly every 5 minutes, but fetching all pages
// for a full region takes ~30-60 seconds. Every 15 minutes keeps data fresh
// while the Expires/ETag cache means unchanged data is skipped entirely.
// syncMarketOrders is single-flight, so a slow run is never doubled up.
// Every run's outcome is recorded in sync_status (see sync-status.service.ts),
// which is what the "Prices as of" badge in the UI reads.
//
// Schedule: '*/15 * * * *' = every 15 minutes (:00, :15, :30, :45)
// Plus one run shortly after startup if prices are already stale, so a
// restart (e.g. a redeploy) doesn't leave old prices up for another 15 minutes.

import cron from 'node-cron';
import { syncMarketOrders } from '../services/esi.service';
import { getMarketFreshness } from '../services/sync-status.service';
import { config } from '../config';
import { isInFlight } from '../utils/concurrency';

const STARTUP_DELAY_MS = 15_000;   // let the server finish starting first

async function runMarketSync(reason: string): Promise<void> {
  if (isInFlight(`market-sync:${config.primaryRegionId}`)) {
    console.warn('[MarketSync] Previous sync still in progress — skipping this tick.');
    return;
  }
  console.log(`[MarketSync] Starting market order sync (${reason})...`);
  try {
    await syncMarketOrders(config.primaryRegionId);
  } catch (err) {
    // Already recorded in sync_status (shown in the UI). Log it and carry on —
    // the job retries on the next tick.
    console.error('[MarketSync] Sync failed:', err instanceof Error ? err.message : err);
  }
}

export function startMarketSyncJob(): void {
  cron.schedule('*/15 * * * *', () => { void runMarketSync('scheduled'); });

  setTimeout(() => {
    getMarketFreshness(config.primaryRegionId)
      .then((f) => {
        if (f.state !== 'fresh') return runMarketSync(`startup — prices ${f.ageMinutes ?? '∞'} min old`);
      })
      .catch((err) => console.error('[MarketSync] Startup freshness check failed:', err));
  }, STARTUP_DELAY_MS);

  console.log('[MarketSync] Market sync scheduled (runs every 15 minutes).');
}
