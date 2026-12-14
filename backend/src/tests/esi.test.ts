// esi.test.ts
// Unit tests for the ESI client: caching (Expires + ETag), pagination,
// "skip if unchanged" for market orders, and 420/429 retry handling.
//
// How it works: axios lets you replace its "adapter" — the function that
// actually sends the HTTP request. We swap in a fake adapter that answers from
// a queue of canned responses and records every request. Everything else
// (interceptors, caching, retry logic) runs for real.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { AxiosError, type InternalAxiosRequestConfig, type AxiosResponse } from 'axios';
import {
  esiHttp,
  esiGet,
  esiAuthGetPaginated,
  esiForEachPageIfChanged,
  esiRetryTiming,
  syncLpOffers,
  syncMarketOrders,
  resetEsiState,
} from '../services/esi.service';
import { getMarketFreshness } from '../services/sync-status.service';
import { ESI_TRANSIENT_MAX_RETRIES } from '../constants';
import { MarketOrder } from '../models/market-order.model';
import { SyncStatus } from '../models/sync-status.model';
import { LpOffer } from '../models/lp-offer.model';
import { LpStoreRate } from '../models/lp-store-rate.model';
import { mapWithConcurrency, singleFlight, isInFlight } from '../utils/concurrency';

// ─── Fake adapter ─────────────────────────────────────────────────────────────

interface FakeResponse {
  status?:  number;
  data?:    unknown;
  headers?: Record<string, string>;
}

type Responder = (cfg: InternalAxiosRequestConfig) => FakeResponse;

let requests: InternalAxiosRequestConfig[] = [];
let responder: Responder = () => ({ status: 200, data: null });
const originalAdapter = esiHttp.defaults.adapter;

/** Headers that make ESI's cache valid for `ttlSec` seconds. */
function cacheHeaders(ttlSec: number, etag = '"v1"'): Record<string, string> {
  const now = Date.now();
  return {
    date:    new Date(now).toUTCString(),
    expires: new Date(now + ttlSec * 1000).toUTCString(),
    etag,
  };
}

beforeEach(() => {
  resetEsiState();
  esiRetryTiming.transientBaseMs = 0;   // retry 5xx instantly instead of sleeping 2s/4s/8s
  requests = [];
  esiHttp.defaults.adapter = async (cfg) => {
    requests.push(cfg);
    const r = responder(cfg);
    const response: AxiosResponse = {
      data:       r.data ?? null,
      status:     r.status ?? 200,
      statusText: '',
      headers:    r.headers ?? {},
      config:     cfg,
      request:    {},
    };
    // Mimic axios: reject when validateStatus says the status is an error
    const ok = cfg.validateStatus ? cfg.validateStatus(response.status) : response.status < 400;
    if (!ok) {
      throw new AxiosError(`HTTP ${response.status}`, AxiosError.ERR_BAD_RESPONSE, cfg, {}, response);
    }
    return response;
  };
});

afterEach(() => {
  esiHttp.defaults.adapter = originalAdapter;
});

// ─── mapWithConcurrency ───────────────────────────────────────────────────────

describe('mapWithConcurrency', () => {
  it('keeps results in input order and never exceeds the limit', async () => {
    let running = 0;
    let maxRunning = 0;

    const results = await mapWithConcurrency([5, 1, 4, 2, 3], 2, async (n) => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await new Promise((r) => setTimeout(r, n * 2));
      running--;
      return n * 10;
    });

    expect(results).toEqual([50, 10, 40, 20, 30]);
    expect(maxRunning).toBe(2);
  });

  it('handles an empty list', async () => {
    expect(await mapWithConcurrency([], 5, async (n: number) => n)).toEqual([]);
  });
});

// ─── singleFlight ─────────────────────────────────────────────────────────────

describe('singleFlight', () => {
  it('shares one run between concurrent callers, then allows a new run', async () => {
    let runs = 0;
    const work = async () => {
      runs++;
      await new Promise((r) => setTimeout(r, 10));
      return runs;
    };

    const [a, b] = await Promise.all([singleFlight('k', work), singleFlight('k', work)]);
    expect(a).toBe(1);
    expect(b).toBe(1);
    expect(runs).toBe(1);
    expect(isInFlight('k')).toBe(false);

    expect(await singleFlight('k', work)).toBe(2);
  });

  it('clears the key even when the run fails', async () => {
    await expect(singleFlight('fail', async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(isInFlight('fail')).toBe(false);
  });
});

// ─── esiGet caching ───────────────────────────────────────────────────────────

describe('esiGet caching', () => {
  it('does not re-request while the Expires time has not passed', async () => {
    responder = () => ({ data: { a: 1 }, headers: cacheHeaders(300) });

    expect(await esiGet('/thing/')).toEqual({ a: 1 });
    expect(await esiGet('/thing/')).toEqual({ a: 1 });

    expect(requests).toHaveLength(1);
  });

  it('sends If-None-Match once expired and reuses cached data on 304', async () => {
    // Already-expired cache (ttl 0) so the second call must go to ESI
    responder = () => ({ data: { a: 1 }, headers: cacheHeaders(0, '"abc"') });
    await esiGet('/thing/');

    responder = () => ({ status: 304, headers: cacheHeaders(300, '"abc"') });
    expect(await esiGet('/thing/')).toEqual({ a: 1 });

    expect(requests).toHaveLength(2);
    expect(requests[1]!.headers['If-None-Match']).toBe('"abc"');
  });

  it('always sends the User-Agent header', async () => {
    responder = () => ({ data: {} });
    await esiGet('/thing/');
    expect(requests[0]!.headers['User-Agent']).toBeTruthy();
  });
});

// ─── Pagination ───────────────────────────────────────────────────────────────

describe('paginated helpers', () => {
  // 3 pages: [1,2], [3,4], [5]
  const pagedResponder: Responder = (cfg) => {
    const page = Number(cfg.params?.page ?? 1);
    const pages: Record<number, number[]> = { 1: [1, 2], 2: [3, 4], 3: [5] };
    return { data: pages[page], headers: { ...cacheHeaders(300), 'x-pages': '3' } };
  };

  it('esiAuthGetPaginated merges all pages in order and sends the token', async () => {
    responder = pagedResponder;

    const all = await esiAuthGetPaginated<number>('/corp/orders/', 'tok');

    expect(all).toEqual([1, 2, 3, 4, 5]);
    expect(requests).toHaveLength(3);
    expect(requests.every((r) => r.headers['Authorization'] === 'Bearer tok')).toBe(true);
  });

  /** Run esiForEachPageIfChanged and collect what onPage received. */
  async function walk(path = '/markets/1/orders/') {
    const seen: number[] = [];
    const result = await esiForEachPageIfChanged<number>(path, {}, async (rows) => { seen.push(...rows); });
    return { result, seen: seen.sort((a, b) => a - b) };
  }

  it('esiForEachPageIfChanged hands over every page once, then reports unchanged while ESI cache is fresh', async () => {
    responder = pagedResponder;

    const first = await walk();
    expect(first.seen).toEqual([1, 2, 3, 4, 5]);
    expect(first.result.status).toBe('complete');

    const second = await walk();
    expect(second.result.status).toBe('unchanged');
    expect(second.seen).toEqual([]);
    expect(requests).toHaveLength(3); // second call made no requests at all
  });

  it('esiForEachPageIfChanged reports unchanged when page 1 answers 304', async () => {
    responder = (cfg) => ({ ...pagedResponder(cfg), headers: { ...cacheHeaders(0), 'x-pages': '3' } });
    await walk();

    responder = () => ({ status: 304, headers: cacheHeaders(300) });
    expect((await walk()).result.status).toBe('unchanged');
  });

  it('keeps going when one page fails for good, reports it, and redoes the full run next time', async () => {
    responder = (cfg) => (Number(cfg.params?.page) === 2 ? { status: 500 } : pagedResponder(cfg));

    const { result, seen } = await walk();
    expect(result.status).toBe('partial');
    expect(result.failedPages).toEqual([2]);
    expect(result.firstError).toContain('page 2');
    expect(seen).toEqual([1, 2, 5]);   // pages 1 and 3 still processed

    // Next attempt must fetch again rather than report "unchanged"
    responder = pagedResponder;
    const retry = await walk();
    expect(retry.result.status).toBe('complete');
    expect(retry.seen).toEqual([1, 2, 3, 4, 5]);
  });

  it('flags a run whose pages came from different ESI snapshots, and does not cache it', async () => {
    responder = (cfg) => {
      const r = pagedResponder(cfg);
      const lastModified = Number(cfg.params?.page) === 3 ? 'Mon, 14 Dec 2026 20:20:00 GMT' : 'Mon, 14 Dec 2026 20:15:00 GMT';
      return { ...r, headers: { ...r.headers!, 'last-modified': lastModified } };
    };

    const first = await walk();
    expect(first.result.status).toBe('complete');
    expect(first.result.consistent).toBe(false);

    // Not cached → the next run fetches again even though Expires hasn't passed
    expect((await walk()).result.status).toBe('complete');
  });
});

// ─── Transient failure retries ────────────────────────────────────────────────

describe('5xx / network retry handling', () => {
  it('retries a 502 and then succeeds', async () => {
    let calls = 0;
    responder = () => (++calls === 1 ? { status: 502 } : { data: { ok: true } });

    expect(await esiGet('/thing/')).toEqual({ ok: true });
    expect(requests).toHaveLength(2);
  });

  it('gives up after the max number of transient retries', async () => {
    responder = () => ({ status: 503 });

    await expect(esiGet('/thing/')).rejects.toThrow();
    expect(requests).toHaveLength(1 + ESI_TRANSIENT_MAX_RETRIES);
  });

  it('retries a timeout (no response at all)', async () => {
    let calls = 0;
    esiHttp.defaults.adapter = async (cfg) => {
      requests.push(cfg);
      if (++calls === 1) throw new AxiosError('timeout', 'ECONNABORTED', cfg);
      return { data: { ok: true }, status: 200, statusText: '', headers: {}, config: cfg, request: {} };
    };

    expect(await esiGet('/thing/')).toEqual({ ok: true });
    expect(requests).toHaveLength(2);
  });
});

// ─── syncMarketOrders ─────────────────────────────────────────────────────────

describe('syncMarketOrders', () => {
  const REGION = 10000002;
  const esiOrder = (orderId: number, price: number) => ({
    order_id: orderId, type_id: 34, location_id: 60003760, volume_total: 10,
    volume_remain: 5, min_volume: 1, price, is_buy_order: false,
    duration: 90, issued: '2026-12-14T20:00:00Z', range: 'region',
  });
  const seedOldOrder = (orderId: number, price: number, snapshotTime = new Date('2026-11-21T04:30:00Z')) =>
    MarketOrder.create({
      orderId, typeId: 34, regionId: REGION, locationId: 60003760, price,
      volumeRemain: 5, volumeTotal: 10, isBuyOrder: false, issued: new Date(),
      duration: 90, minVolume: 1, range: 'region', snapshotTime,
    });

  // 2 pages: orders 1+2 on page 1, order 3 on page 2
  const marketResponder = (failPage2 = false): Responder => (cfg) => {
    const page = Number(cfg.params?.page ?? 1);
    if (failPage2 && page === 2) return { status: 500 };
    const pages: Record<number, unknown[]> = {
      1: [esiOrder(1, 70_000_000), esiOrder(2, 72_000_000)],
      2: [esiOrder(3, 73_000_000)],
    };
    return { data: pages[page], headers: { ...cacheHeaders(300), 'x-pages': '2' } };
  };

  it('writes fresh prices, deletes vanished orders and records success', async () => {
    await seedOldOrder(1, 104_500_000);   // still listed — price changed
    await seedOldOrder(99, 110_000_000);  // filled/cancelled since — must go
    responder = marketResponder();

    expect(await syncMarketOrders(REGION)).toBe(3);

    const orders = await MarketOrder.find({ regionId: REGION }).sort({ orderId: 1 }).lean();
    expect(orders.map((o) => [o.orderId, o.price])).toEqual([
      [1, 70_000_000], [2, 72_000_000], [3, 73_000_000],
    ]);

    const status = await SyncStatus.findOne({ key: `market-orders:${REGION}` }).lean();
    expect(status?.lastSuccessAt).toBeInstanceOf(Date);
    expect(status?.consecutiveFailures).toBe(0);
    expect(status?.lastPagesTotal).toBe(2);
  });

  it('on a partial run: keeps the pages it got, deletes nothing, and records the failure', async () => {
    await seedOldOrder(3, 104_500_000);   // lives on the page that will fail
    responder = marketResponder(true);

    expect(await syncMarketOrders(REGION)).toBe(2);

    // Page 1 orders updated; order 3 kept (we couldn't see its page), not deleted
    const prices = new Map((await MarketOrder.find({ regionId: REGION }).lean()).map((o) => [o.orderId, o.price]));
    expect(prices.get(1)).toBe(70_000_000);
    expect(prices.get(3)).toBe(104_500_000);

    const status = await SyncStatus.findOne({ key: `market-orders:${REGION}` }).lean();
    expect(status?.lastSuccessAt).toBeNull();          // "prices as of" not moved forward
    expect(status?.consecutiveFailures).toBe(1);
    expect(status?.lastError).toContain('1 of 2 pages failed');
  });

  it('records a failure and rethrows when page 1 fails', async () => {
    responder = () => ({ status: 404 });

    await expect(syncMarketOrders(REGION)).rejects.toThrow();
    const status = await SyncStatus.findOne({ key: `market-orders:${REGION}` }).lean();
    expect(status?.lastError).toContain('page 1');
    expect(status?.consecutiveFailures).toBe(1);
  });

  it('getMarketFreshness falls back to the newest order when no sync has been tracked yet', async () => {
    const threeWeeksAgo = new Date(Date.now() - 21 * 24 * 60 * 60 * 1000);
    await seedOldOrder(1, 104_500_000, threeWeeksAgo);

    const f = await getMarketFreshness(REGION);
    expect(f.state).toBe('stale');
    expect(f.pricesAsOf).toBe(threeWeeksAgo.toISOString());
    expect(f.ageMinutes).toBeGreaterThan(30_000);
  });

  it('getMarketFreshness reports fresh right after a successful sync', async () => {
    responder = marketResponder();
    await syncMarketOrders(REGION);

    const f = await getMarketFreshness(REGION);
    expect(f.state).toBe('fresh');
    expect(f.ageMinutes).toBe(0);
    expect(f.lastError).toBeNull();
  });
});

// ─── Retry handling ───────────────────────────────────────────────────────────

describe('420 / 429 retry handling', () => {
  it('retries a 429 after Retry-After and then succeeds', async () => {
    let calls = 0;
    responder = () => {
      calls++;
      return calls === 1
        ? { status: 429, headers: { 'retry-after': '0' } }
        : { data: { ok: true } };
    };

    expect(await esiGet('/thing/')).toEqual({ ok: true });
    expect(requests).toHaveLength(2);
  });

  it('gives up after the max number of retries', async () => {
    responder = () => ({ status: 429, headers: { 'retry-after': '0' } });

    await expect(esiGet('/thing/')).rejects.toThrow();
    expect(requests).toHaveLength(3); // 1 attempt + 2 retries
  });

  it('does not retry ordinary errors like 404', async () => {
    responder = () => ({ status: 404 });

    await expect(esiGet('/thing/')).rejects.toThrow();
    expect(requests).toHaveLength(1);
  });
});

// ─── syncLpOffers ─────────────────────────────────────────────────────────────

describe('syncLpOffers', () => {
  const esiOffer = (offerId: number, typeId: number) => ({
    offer_id: offerId, type_id: typeId, quantity: 1,
    lp_cost: 1000, isk_cost: 500_000, required_items: [],
  });

  it('adds new offers, removes discontinued ones, and leaves failed corps alone', async () => {
    // Corp 1: has a store. Corp 2: ESI errors (500). Corp 3: no store (404).
    await LpStoreRate.create([
      { corporationId: 1, corporationName: 'Store Corp' },
      { corporationId: 2, corporationName: 'Flaky Corp' },
      { corporationId: 3, corporationName: 'No Store Corp' },
    ]);
    // Already in the DB: offer 10 (still sold), offer 11 (discontinued by CCP),
    // and an offer for corp 2 (must survive because corp 2's request failed)
    await LpOffer.create([
      { corporationId: 1, offerId: 10, typeId: 100, quantity: 1, lpCost: 1, iskCost: 1, requiredItems: [] },
      { corporationId: 1, offerId: 11, typeId: 101, quantity: 1, lpCost: 1, iskCost: 1, requiredItems: [] },
      { corporationId: 2, offerId: 20, typeId: 200, quantity: 1, lpCost: 1, iskCost: 1, requiredItems: [] },
    ]);

    responder = (cfg) => {
      if (cfg.url?.includes('/loyalty/stores/1/')) {
        // Store now sells offer 10 (updated LP cost) and a brand-new offer 12
        return { data: [esiOffer(10, 100), esiOffer(12, 102)], headers: cacheHeaders(300) };
      }
      if (cfg.url?.includes('/loyalty/stores/2/')) return { status: 500 };
      return { status: 404 };
    };

    const count = await syncLpOffers();

    expect(count).toBe(2);
    const corp1 = await LpOffer.find({ corporationId: 1 }).sort({ offerId: 1 }).lean();
    expect(corp1.map((o) => o.offerId)).toEqual([10, 12]);   // 11 removed, 12 added
    expect(corp1[0]!.lpCost).toBe(1000);                       // 10 updated
    expect(await LpOffer.countDocuments({ corporationId: 2 })).toBe(1); // untouched
  });
});
