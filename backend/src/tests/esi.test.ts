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
  esiGetPaginatedIfChanged,
  syncLpOffers,
  resetEsiState,
} from '../services/esi.service';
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

  it('esiGetPaginatedIfChanged returns data once, then null while ESI cache is fresh', async () => {
    responder = pagedResponder;

    expect(await esiGetPaginatedIfChanged<number>('/markets/1/orders/')).toEqual([1, 2, 3, 4, 5]);
    expect(await esiGetPaginatedIfChanged<number>('/markets/1/orders/')).toBeNull();

    expect(requests).toHaveLength(3); // second call made no requests at all
  });

  it('esiGetPaginatedIfChanged returns null when page 1 answers 304', async () => {
    responder = (cfg) => ({ ...pagedResponder(cfg), headers: { ...cacheHeaders(0), 'x-pages': '3' } });
    await esiGetPaginatedIfChanged<number>('/markets/1/orders/');

    responder = () => ({ status: 304, headers: cacheHeaders(300) });
    expect(await esiGetPaginatedIfChanged<number>('/markets/1/orders/')).toBeNull();
  });

  it('esiGetPaginatedIfChanged does not mark data as synced when a page fails', async () => {
    responder = (cfg) => (Number(cfg.params?.page) === 2 ? { status: 500 } : pagedResponder(cfg));
    await expect(esiGetPaginatedIfChanged<number>('/markets/1/orders/')).rejects.toThrow();

    // Next attempt must fetch again rather than report "unchanged"
    responder = pagedResponder;
    expect(await esiGetPaginatedIfChanged<number>('/markets/1/orders/')).toEqual([1, 2, 3, 4, 5]);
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
