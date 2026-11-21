// lp-offers-sync.job.ts
// Cron job that refreshes LP store offers (lp_offers) from ESI once a day.
//
// LP store contents rarely change (usually only with game patches), so daily
// is plenty. Before this job existed, offers only updated when someone hit
// POST /api/sync/lp-offers by hand.
//
// Schedule: '30 12 * * *' = 12:30 UTC daily — after EVE downtime (11:00 UTC)
// and after the 12:00 history sync, so the jobs don't overlap.
// syncLpOffers is single-flight, so a manual sync and this job never double up.

import cron from 'node-cron';
import { syncLpOffers } from '../services/esi.service';

export function startLpOffersSyncJob(): void {
  cron.schedule('30 12 * * *', async () => {
    console.log('[LpOffersSync] Starting daily LP offers sync...');
    try {
      await syncLpOffers();
    } catch (err) {
      console.error('[LpOffersSync] Sync failed:', err instanceof Error ? err.message : err);
    }
  });

  console.log('[LpOffersSync] LP offers sync scheduled (daily at 12:30 UTC).');
}
