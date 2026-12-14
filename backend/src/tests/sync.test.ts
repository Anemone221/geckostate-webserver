// sync.test.ts
// Tests for POST /api/sync/market and POST /api/sync/lp-offers.
//
// The ESI service is mocked — these tests verify that the route layer:
//   1. Calls the right service function
//   2. Returns the expected response shape
//   3. Propagates errors to the global error handler (→ 500)
//   4. Rejects unauthenticated requests (→ 401)
//
// No real HTTP calls to CCP are made here.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../app';
import { loginAgent } from './seed';
import { SyncStatus } from '../models/sync-status.model';
import { config } from '../config';

// vi.mock is hoisted to the top of the file by Vitest before any imports run.
// This replaces the real esi.service module with our stub for all tests in this file.
// Mock SSO so loginAgent() can complete the login flow without calling CCP
vi.mock('../services/sso.service', async () => (await import('./seed')).createSsoMock());

vi.mock('../services/esi.service', () => ({
  syncMarketOrders: vi.fn(),
  syncLpOffers: vi.fn(),
}));

// Import after mock declaration so we get the mocked versions.
// These are cast to vi.Mock so TypeScript allows .mockResolvedValue etc.
import * as esiService from '../services/esi.service';

const syncMarketOrders = esiService.syncMarketOrders as ReturnType<typeof vi.fn>;
const syncLpOffers    = esiService.syncLpOffers    as ReturnType<typeof vi.fn>;

const app = createApp();

// Authenticated supertest agent — recreated before each test because
// setup.ts wipes the database (including sessions) between tests.
let agent: Awaited<ReturnType<typeof loginAgent>>['agent'];

// ─── POST /api/sync/market ────────────────────────────────────────────────────

describe('POST /api/sync/market', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    ({ agent } = await loginAgent(app));
  });

  it('returns 401 and does not sync when not logged in', async () => {
    const res = await request(app).post('/api/sync/market');

    expect(res.status).toBe(401);
    expect(syncMarketOrders).not.toHaveBeenCalled();
  });

  it('returns 200 with ok:true and ordersUpserted count', async () => {
    syncMarketOrders.mockResolvedValue(428);

    const res = await agent.post('/api/sync/market');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, ordersUpserted: 428 });
  });

  it('calls syncMarketOrders exactly once with a region ID number', async () => {
    syncMarketOrders.mockResolvedValue(0);

    await agent.post('/api/sync/market');

    expect(syncMarketOrders).toHaveBeenCalledTimes(1);
    expect(syncMarketOrders).toHaveBeenCalledWith(expect.any(Number));
  });

  it('returns 500 when syncMarketOrders throws an unexpected error', async () => {
    syncMarketOrders.mockRejectedValue(new Error('ESI connection refused'));

    const res = await agent.post('/api/sync/market');

    expect(res.status).toBe(500);
    expect(res.body).toHaveProperty('error');
  });
});

// ─── POST /api/sync/lp-offers ─────────────────────────────────────────────────

describe('POST /api/sync/lp-offers', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    ({ agent } = await loginAgent(app));
  });

  it('returns 401 and does not sync when not logged in', async () => {
    const res = await request(app).post('/api/sync/lp-offers');

    expect(res.status).toBe(401);
    expect(syncLpOffers).not.toHaveBeenCalled();
  });

  it('returns 200 with ok:true and offersUpserted count', async () => {
    syncLpOffers.mockResolvedValue(32_824);

    const res = await agent.post('/api/sync/lp-offers');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, offersUpserted: 32_824 });
  });

  it('calls syncLpOffers exactly once with no arguments', async () => {
    syncLpOffers.mockResolvedValue(0);

    await agent.post('/api/sync/lp-offers');

    expect(syncLpOffers).toHaveBeenCalledTimes(1);
    expect(syncLpOffers).toHaveBeenCalledWith();
  });

  it('returns 500 when syncLpOffers throws an unexpected error', async () => {
    syncLpOffers.mockRejectedValue(new Error('ESI rate limited'));

    const res = await agent.post('/api/sync/lp-offers');

    expect(res.status).toBe(500);
    expect(res.body).toHaveProperty('error');
  });
});

// ─── GET /api/sync/status ─────────────────────────────────────────────────────

describe('GET /api/sync/status', () => {
  beforeEach(async () => {
    ({ agent } = await loginAgent(app));
  });

  it('returns 401 when not logged in', async () => {
    const res = await request(app).get('/api/sync/status');
    expect(res.status).toBe(401);
  });

  it('reports "never" when no market data has been synced', async () => {
    const res = await agent.get('/api/sync/status');

    expect(res.status).toBe(200);
    expect(res.body.market).toMatchObject({ state: 'never', pricesAsOf: null, ageMinutes: null });
  });

  it('reports stale with the error when the last success is old and runs are failing', async () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await SyncStatus.create({
      key: `market-orders:${config.primaryRegionId}`,
      lastSuccessAt: twoHoursAgo,
      lastError: '12 of 428 pages failed',
      lastErrorAt: new Date(),
      consecutiveFailures: 8,
    });

    const res = await agent.get('/api/sync/status');

    expect(res.body.market).toMatchObject({
      state: 'stale',
      pricesAsOf: twoHoursAgo.toISOString(),
      lastError: '12 of 428 pages failed',
      consecutiveFailures: 8,
    });
    expect(res.body.market.ageMinutes).toBeGreaterThanOrEqual(119);
  });
});
