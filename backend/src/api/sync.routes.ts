// sync.routes.ts
// Manual trigger endpoints for ESI data syncs.
// Useful for testing and for forcing a refresh outside the cron schedule.
// In production the cron jobs call these same functions automatically.

import { Router, Request, Response, NextFunction } from 'express';
import { syncMarketOrders, syncLpOffers } from '../services/esi.service';
import { getMarketFreshness } from '../services/sync-status.service';
import { config } from '../config';
import { requireAuth } from '../middleware/auth.middleware';

const router = Router();

// Syncs are expensive (a full Jita order sync is hundreds of ESI requests), so
// only logged-in users may trigger them. Without this, anyone who can reach the
// server could hammer ESI on our behalf and burn our error-limit budget.
router.use(requireAuth);

// GET /api/sync/status
// How fresh the market prices are, and why if they're not. Cheap (one or two
// small DB reads) — the frontend polls it every minute for the header badge.
router.get('/status', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const market = await getMarketFreshness(config.primaryRegionId);
    res.json({ market });
  } catch (err) {
    next(err);
  }
});

// POST /api/sync/market
// Triggers a full market order sync for the primary region.
// Takes a minute or two — fetches all pages from ESI and upserts to MongoDB.
router.post('/market', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const count = await syncMarketOrders(config.primaryRegionId);
    res.json({ ok: true, ordersUpserted: count });
  } catch (err) {
    next(err);
  }
});

// POST /api/sync/lp-offers
// Triggers LP store offer sync for all known NPC corporations.
// Fetches from ESI, skips corps with no LP store (404), upserts to lp_offers.
router.post('/lp-offers', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const count = await syncLpOffers();
    res.json({ ok: true, offersUpserted: count });
  } catch (err) {
    next(err);
  }
});

export default router;
