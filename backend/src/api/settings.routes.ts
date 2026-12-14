// settings.routes.ts
// Per-character calculation settings — GET to read, PUT to update.
// These are the parameters that vary by character (skills, standings):
// broker fee, sales tax, volume cap, logistics cost per m³, and the
// volume averaging window (3 / 7 / 30 days).
//
// Requires authentication — settings are scoped to the logged-in character.

import { Router, Request, Response, NextFunction } from 'express';
import { Settings } from '../models/settings.model';
import { AppError } from '../middleware/error.middleware';
import { requireAuth } from '../middleware/auth.middleware';
import { DEFAULT_VOLUME_WINDOW_DAYS, VOLUME_WINDOW_OPTIONS } from '../constants';

const router = Router();

// Fields returned to the client
const SETTINGS_PROJECTION = {
  brokerFeePct: 1, salesTaxPct: 1, weeklyVolumePct: 1, logisticsCostPerM3: 1, volumeWindowDays: 1,
};

// Settings documents created before volumeWindowDays existed don't have it —
// fill in the default so the client always gets a value.
function withDefaults<T extends { volumeWindowDays?: number } | null>(s: T): T {
  if (s && s.volumeWindowDays === undefined) s.volumeWindowDays = DEFAULT_VOLUME_WINDOW_DAYS;
  return s;
}

// All settings routes require authentication
router.use(requireAuth);

// GET /api/settings
// Returns the current character's settings. Creates defaults if missing.
router.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const characterId = req.session.characterId!;

    // Upsert: find existing or create with defaults
    const settings = await Settings.findOneAndUpdate(
      { characterId },
      { $setOnInsert: { characterId } },
      {
        new: true,
        upsert: true,
        projection: SETTINGS_PROJECTION,
      },
    ).lean();

    res.json(withDefaults(settings));
  } catch (err) {
    next(err);
  }
});

// PUT /api/settings
// Updates one or more settings fields for the current character.
// Body example: { "brokerFeePct": 0.02, "salesTaxPct": 0.015 }
router.put('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const characterId = req.session.characterId!;
    const allowed = ['brokerFeePct', 'salesTaxPct', 'weeklyVolumePct', 'logisticsCostPerM3'];
    const updates: Record<string, number> = {};

    for (const key of allowed) {
      const val = (req.body as Record<string, unknown>)[key];
      if (val !== undefined) {
        if (typeof val !== 'number' || isNaN(val) || !isFinite(val) || val < 0) {
          throw new AppError(400, `${key} must be a non-negative number`);
        }
        updates[key] = val;
      }
    }

    // volumeWindowDays is a pick-list, not a free number
    const windowVal = (req.body as Record<string, unknown>)['volumeWindowDays'];
    if (windowVal !== undefined) {
      if (!(VOLUME_WINDOW_OPTIONS as readonly unknown[]).includes(windowVal)) {
        throw new AppError(400, `volumeWindowDays must be one of: ${VOLUME_WINDOW_OPTIONS.join(', ')}`);
      }
      updates['volumeWindowDays'] = windowVal as number;
    }

    if (Object.keys(updates).length === 0) {
      throw new AppError(400, `No valid fields provided. Allowed: ${[...allowed, 'volumeWindowDays'].join(', ')}`);
    }

    const updated = await Settings.findOneAndUpdate(
      { characterId },
      { $set: updates },
      {
        new: true,
        upsert: true,
        projection: SETTINGS_PROJECTION,
        setDefaultsOnInsert: true,
      },
    ).lean();

    res.json(withDefaults(updated));
  } catch (err) {
    next(err);
  }
});

export default router;
