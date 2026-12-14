// esi.service.ts
// Custom axios-based client for the EVE ESI API.
//
// Why custom instead of a library?
//   The @lgriffin/esi.ts library was rejected due to transitive dependency vulnerabilities.
//   This client is thin, zero-dependency beyond axios, and does exactly what we need.
//
// What it does:
//   - One shared axios instance (esiHttp) adds User-Agent, timeout, and base URL
//   - Error-limit protection: reads X-ESI-Error-Limit-Remain/Reset on every response
//     and pauses new requests when we're close to being blocked
//   - Retries 420 (error-limited) and 429 (rate-limited, honours Retry-After)
//   - Respects CCP's Expires header: skips requests entirely when cache is still fresh
//   - ETag caching: sends If-None-Match; on 304, reuses cached data
//   - Paginated fetching: reads X-Pages and fetches the rest with limited concurrency
//   - syncMarketOrders(): fetches all orders for a region and upserts to market_orders
//   - syncLpOffers():     fetches LP store offers for every NPC corp and upserts to lp_offers
//
// CCP cache compliance (https://developers.eveonline.com/docs/services/esi/best-practices/):
//   1. Do NOT re-request before the Expires header time (can result in bans)
//   2. Use ETags (If-None-Match) for conditional requests after cache expires
//   3. Store ETags independently from cache expiry
//
// To handle clock skew between our server and CCP's, we compute a relative TTL:
//   ttlMs = Date.parse(Expires) - Date.parse(Date header)
//   cacheUntil = Date.now() + ttlMs

import axios, { AxiosError, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios';
import { config } from '../config';
import { MarketOrder } from '../models/market-order.model';
import { LpOffer } from '../models/lp-offer.model';
import { LpStoreRate } from '../models/lp-store-rate.model';
import {
  BATCH_SIZE,
  LP_SYNC_BATCH_SIZE,
  ESI_PAGE_CONCURRENCY,
  ESI_ERROR_LIMIT_THRESHOLD,
  ESI_MAX_RETRIES,
  ESI_MAX_RETRY_WAIT_MS,
} from '../constants';
import { mapWithConcurrency, singleFlight, sleep } from '../utils/concurrency';

// ─── HTTP client ──────────────────────────────────────────────────────────────

const ESI_BASE = 'https://esi.evetech.net/latest';

/**
 * Shared axios instance for every ESI call. Using one instance means the
 * error-limit and retry logic below (interceptors) applies everywhere.
 * Exported so tests can inspect/mock it.
 */
export const esiHttp = axios.create({
  baseURL: ESI_BASE,
  timeout: 30_000,
  headers: {
    'User-Agent': config.esi.userAgent,
    'Accept':     'application/json',
  },
});

type Headers = Record<string, unknown>;

function headerInt(headers: Headers | undefined, name: string): number | null {
  const raw = headers?.[name];
  if (raw === undefined || raw === null) return null;
  const n = parseInt(String(raw), 10);
  return Number.isFinite(n) ? n : null;
}

// ─── Error-limit tracking ─────────────────────────────────────────────────────
//
// ESI counts our 4xx/5xx responses in a rolling window (~100 allowed). Every
// response tells us how many errors we have left and when the window resets.
// If we run out, ESI returns 420 for everything — and repeatedly hitting that
// can get the app banned. So: when few errors remain, pause until the reset.

const errorLimit = {
  remain:  Infinity,   // errors left in the current window (unknown until first response)
  resetAt: 0,          // Date.now()-based time the window resets
};

function recordErrorLimit(headers: Headers | undefined): void {
  const remain = headerInt(headers, 'x-esi-error-limit-remain');
  const reset  = headerInt(headers, 'x-esi-error-limit-reset');
  if (remain !== null && reset !== null) {
    errorLimit.remain  = remain;
    errorLimit.resetAt = Date.now() + reset * 1000;
  }
}

// Before each request: if we're nearly out of errors, wait for the window to reset.
esiHttp.interceptors.request.use(async (req) => {
  if (errorLimit.remain < ESI_ERROR_LIMIT_THRESHOLD && Date.now() < errorLimit.resetAt) {
    const waitMs = errorLimit.resetAt - Date.now() + 1000;
    console.warn(
      `[ESI] Only ${errorLimit.remain} errors left in ESI's window — ` +
      `pausing ${Math.ceil(waitMs / 1000)}s until it resets.`
    );
    await sleep(waitMs);
    // The window has reset; the next response will tell us the real value
    errorLimit.remain = Infinity;
  }
  return req;
});

type RetryableConfig = InternalAxiosRequestConfig & { _esiRetryCount?: number };

/** How long to wait before retrying a 420/429 response. */
function retryWaitMs(res: AxiosResponse): number {
  const retryAfter = headerInt(res.headers as Headers, 'retry-after');
  if (retryAfter !== null) return retryAfter * 1000;
  if (res.status === 420 && errorLimit.resetAt > Date.now()) {
    return errorLimit.resetAt - Date.now() + 1000;
  }
  return 60_000;
}

// After each response: track the error limit, and retry 420/429 a couple of times.
//   420 = "error limited" (we made too many errors recently)
//   429 = "rate limited"  (CCP's per-route request budgets, e.g. corp wallets)
esiHttp.interceptors.response.use(
  (res) => {
    recordErrorLimit(res.headers as Headers);
    return res;
  },
  async (err: AxiosError) => {
    const res = err.response;
    if (res) recordErrorLimit(res.headers as Headers);

    const cfg = err.config as RetryableConfig | undefined;
    if (!cfg || !res || (res.status !== 420 && res.status !== 429)) throw err;

    const attempt = cfg._esiRetryCount ?? 0;
    const waitMs  = retryWaitMs(res);
    if (attempt >= ESI_MAX_RETRIES || waitMs > ESI_MAX_RETRY_WAIT_MS) throw err;

    cfg._esiRetryCount = attempt + 1;
    console.warn(
      `[ESI] HTTP ${res.status} on ${cfg.url} — retrying in ${Math.ceil(waitMs / 1000)}s ` +
      `(attempt ${attempt + 1}/${ESI_MAX_RETRIES}).`
    );
    await sleep(waitMs);
    return esiHttp.request(cfg);
  },
);

// ─── ESI cache ────────────────────────────────────────────────────────────────

// In-memory cache that persists for the lifetime of the server process.
// Key = path + query string (+ a suffix describing the kind of entry).
// Stores the ETag (for conditional requests) and the Expires time (to skip
// requests entirely when CCP says the data hasn't changed yet).
interface CacheEntry {
  etag:      string;
  data:      unknown;
  expiresAt: number;   // Date.now()-based timestamp when cache expires (0 = unknown)
  lastUsed:  number;   // for sweeping entries nobody has asked for in a long time
}

const esiCache = new Map<string, CacheEntry>();

// Entries unused for this long are dropped. Without this, keys that are only
// ever used once (e.g. wallet transaction pages with a specific from_id) would
// accumulate for as long as the server runs.
const CACHE_EVICT_UNUSED_MS = 6 * 60 * 60 * 1000;   // 6 hours
const CACHE_SWEEP_INTERVAL_MS = 10 * 60 * 1000;     // check at most every 10 min
let lastSweep = Date.now();

function cacheGet(key: string): CacheEntry | undefined {
  const entry = esiCache.get(key);
  if (entry) entry.lastUsed = Date.now();
  return entry;
}

function cacheSet(key: string, entry: Omit<CacheEntry, 'lastUsed'>): void {
  esiCache.set(key, { ...entry, lastUsed: Date.now() });

  const now = Date.now();
  if (now - lastSweep < CACHE_SWEEP_INTERVAL_MS) return;
  lastSweep = now;
  for (const [k, e] of esiCache) {
    if (now - e.lastUsed > CACHE_EVICT_UNUSED_MS) esiCache.delete(k);
  }
}

/** Reset all in-memory ESI state. Intended for tests. */
export function resetEsiState(): void {
  esiCache.clear();
  errorLimit.remain  = Infinity;
  errorLimit.resetAt = 0;
}

/**
 * Parse the Expires and Date headers from an ESI response to compute
 * a local expiry timestamp. Uses relative TTL to handle clock skew.
 */
function parseExpiry(headers: Headers): number {
  const expiresStr = headers['expires'] as string | undefined;
  const dateStr = headers['date'] as string | undefined;
  if (!expiresStr) return 0;

  const expiresMs = Date.parse(expiresStr);
  if (isNaN(expiresMs)) return 0;

  // Use relative TTL to avoid clock skew issues
  const dateMs = dateStr ? Date.parse(dateStr) : Date.now();
  if (isNaN(dateMs)) return Date.now();

  const ttlMs = expiresMs - dateMs;
  return Date.now() + Math.max(ttlMs, 0);
}

/** Build a cache key from path + params. */
function buildCacheKey(path: string, params: Record<string, unknown>): string {
  const entries = Object.entries(params).map(([k, v]) => [k, String(v)] as [string, string]);
  return `${path}?${new URLSearchParams(entries).toString()}`;
}

const isOkOrNotModified = (status: number) => status === 200 || status === 304;

// ─── Single-request GET (public or authenticated) ─────────────────────────────

// Makes a single ESI GET request with Expires + ETag caching.
// 1. If cache is fresh (Expires not reached) → return cached data, no request
// 2. If cache is stale → send If-None-Match; on 304, return cached data
// 3. On 200 → store new data, ETag, and Expires time
async function cachedGet<T>(
  path: string,
  params: Record<string, unknown>,
  accessToken?: string,
): Promise<T> {
  const fullParams = { datasource: 'tranquility', ...params };
  const cacheKey = buildCacheKey(path, fullParams) + (accessToken ? ':auth' : '');
  const cached = cacheGet(cacheKey);

  if (cached && cached.expiresAt > Date.now()) {
    return cached.data as T;
  }

  const headers: Record<string, string> = {};
  if (accessToken) headers['Authorization'] = `Bearer ${accessToken}`;
  if (cached?.etag) headers['If-None-Match'] = cached.etag;

  const response = await esiHttp.get<T>(path, {
    params: fullParams,
    headers,
    validateStatus: isOkOrNotModified,
  });

  const expiresAt = parseExpiry(response.headers as Headers);

  if (response.status === 304 && cached) {
    // Data unchanged — extend expiry and reuse cached data
    cached.expiresAt = expiresAt;
    return cached.data as T;
  }

  cacheSet(cacheKey, {
    etag: (response.headers['etag'] as string | undefined) ?? '',
    data: response.data,
    expiresAt,
  });
  return response.data;
}

/** Public (unauthenticated) ESI GET with caching. */
export function esiGet<T>(path: string, params: Record<string, unknown> = {}): Promise<T> {
  return cachedGet<T>(path, params);
}

/** Authenticated ESI GET with caching (adds Authorization: Bearer). */
export function esiAuthGet<T>(
  path: string,
  accessToken: string,
  params: Record<string, unknown> = {},
): Promise<T> {
  return cachedGet<T>(path, params, accessToken);
}

// ─── Paginated GET helpers (X-Pages) ──────────────────────────────────────────

/** Fetch pages 2..totalPages with limited concurrency, in page order. */
async function fetchRemainingPages<T>(
  path: string,
  params: Record<string, unknown>,
  headers: Record<string, string>,
  totalPages: number,
): Promise<T[]> {
  const pageNumbers = Array.from({ length: totalPages - 1 }, (_, i) => i + 2);
  const pages = await mapWithConcurrency(pageNumbers, ESI_PAGE_CONCURRENCY, async (page) => {
    const res = await esiHttp.get<T[]>(path, { params: { ...params, page }, headers });
    return res.data;
  });
  return pages.flat();
}

/**
 * Fetch every page of a public paginated endpoint — but ONLY if it changed.
 *
 * Returns `null` when ESI says the data is unchanged (cache still fresh, or
 * page 1 answered 304 Not Modified), so the caller can skip its work entirely.
 *
 * Unlike the other helpers, this does NOT keep the data in memory — only the
 * ETag and expiry. It's meant for huge endpoints like a region's market orders
 * (hundreds of thousands of rows), which already live in MongoDB after a sync.
 *
 * The cache entry is written only after every page succeeds, so a failed sync
 * is retried properly next time instead of being treated as "unchanged".
 */
export async function esiGetPaginatedIfChanged<T>(
  path: string,
  params: Record<string, unknown> = {},
): Promise<T[] | null> {
  const fullParams = { datasource: 'tranquility', ...params };
  const cacheKey = buildCacheKey(path, fullParams) + ':paginated-meta';
  const cached = cacheGet(cacheKey);

  if (cached && cached.expiresAt > Date.now()) return null;

  const headers: Record<string, string> = {};
  if (cached?.etag) headers['If-None-Match'] = cached.etag;

  const first = await esiHttp.get<T[]>(path, {
    params: { ...fullParams, page: 1 },
    headers,
    validateStatus: isOkOrNotModified,
  });
  const expiresAt = parseExpiry(first.headers as Headers);

  if (first.status === 304 && cached) {
    cached.expiresAt = expiresAt;
    return null;
  }

  const totalPages = parseInt(String(first.headers['x-pages'] ?? '1'), 10) || 1;
  const all: T[] = [...first.data];
  if (totalPages > 1) {
    all.push(...await fetchRemainingPages<T>(path, fullParams, {}, totalPages));
  }

  cacheSet(cacheKey, {
    etag: (first.headers['etag'] as string | undefined) ?? '',
    data: null,
    expiresAt,
  });
  return all;
}

/**
 * Fetch every page of an authenticated paginated endpoint (corp orders,
 * journal, industry jobs). These are small, so the merged result IS cached:
 * while fresh it's returned without a request; once stale, page 1 is
 * re-requested with If-None-Match and a 304 reuses the cached result.
 */
export async function esiAuthGetPaginated<T>(
  path: string,
  accessToken: string,
  params: Record<string, unknown> = {},
): Promise<T[]> {
  const fullParams = { datasource: 'tranquility', ...params };
  const cacheKey = buildCacheKey(path, fullParams) + ':auth-paginated';
  const cached = cacheGet(cacheKey);

  if (cached && cached.expiresAt > Date.now()) {
    return cached.data as T[];
  }

  const authHeaders: Record<string, string> = { 'Authorization': `Bearer ${accessToken}` };
  const firstHeaders = { ...authHeaders };
  if (cached?.etag) firstHeaders['If-None-Match'] = cached.etag;

  const first = await esiHttp.get<T[]>(path, {
    params: { ...fullParams, page: 1 },
    headers: firstHeaders,
    validateStatus: isOkOrNotModified,
  });
  const expiresAt = parseExpiry(first.headers as Headers);

  if (first.status === 304 && cached) {
    cached.expiresAt = expiresAt;
    return cached.data as T[];
  }

  const totalPages = parseInt(String(first.headers['x-pages'] ?? '1'), 10) || 1;
  const all: T[] = [...first.data];
  if (totalPages > 1) {
    all.push(...await fetchRemainingPages<T>(path, fullParams, authHeaders, totalPages));
  }

  cacheSet(cacheKey, {
    etag: (first.headers['etag'] as string | undefined) ?? '',
    data: all,
    expiresAt,
  });
  return all;
}

// ─── ESI response types ───────────────────────────────────────────────────────

interface EsiOrder {
  order_id: number;
  type_id: number;
  location_id: number;
  volume_total: number;
  volume_remain: number;
  min_volume: number;
  price: number;
  is_buy_order: boolean;
  duration: number;
  issued: string;
  range: string;
}

interface EsiLpOffer {
  offer_id: number;
  type_id: number;
  quantity: number;
  lp_cost: number;
  isk_cost: number;
  required_items: Array<{ type_id: number; quantity: number }>;
}

// ─── Market order sync ────────────────────────────────────────────────────────

// Fetches all live market orders for a region from ESI and upserts them into
// the market_orders collection. Stale orders (filled/cancelled since last sync)
// are deleted by comparing snapshotTime.
// Wrapped in singleFlight: if a sync for this region is already running (slow
// cron run, or a manual /api/sync/market), callers share it instead of
// starting a second full sync on top.
export function syncMarketOrders(regionId: number): Promise<number> {
  return singleFlight(`market-sync:${regionId}`, () => doSyncMarketOrders(regionId));
}

async function doSyncMarketOrders(regionId: number): Promise<number> {
  console.log(`[ESI] Syncing market orders for region ${regionId}...`);

  const orders = await esiGetPaginatedIfChanged<EsiOrder>(
    `/markets/${regionId}/orders/`,
    { order_type: 'all' }
  );

  // null = ESI says nothing changed since our last successful sync (its cache
  // hasn't expired, or it answered 304). Our DB already matches — skip the
  // expensive rewrite of every order.
  if (orders === null) {
    console.log(`[ESI] Market orders for region ${regionId} unchanged since last sync — skipping.`);
    return 0;
  }

  const snapshotTime = new Date();
  let batch: Parameters<typeof MarketOrder.bulkWrite>[0] = [];
  let total = 0;

  for (const order of orders) {
    batch.push({
      updateOne: {
        filter: { orderId: order.order_id },
        update: {
          $set: {
            orderId: order.order_id,
            typeId: order.type_id,
            regionId,
            locationId: order.location_id,
            price: order.price,
            volumeRemain: order.volume_remain,
            volumeTotal: order.volume_total,
            isBuyOrder: order.is_buy_order,
            issued: new Date(order.issued),
            duration: order.duration,
            minVolume: order.min_volume,
            range: order.range,
            snapshotTime,
          },
        },
        upsert: true,
      },
    });

    if (batch.length >= BATCH_SIZE) {
      await MarketOrder.bulkWrite(batch.splice(0, BATCH_SIZE), { ordered: false });
      total += BATCH_SIZE;
    }
  }

  if (batch.length > 0) {
    await MarketOrder.bulkWrite(batch, { ordered: false });
    total += batch.length;
  }

  // Delete stale orders for this region (filled/cancelled since we fetched)
  const deleteResult = await MarketOrder.deleteMany({
    regionId,
    snapshotTime: { $lt: snapshotTime },
  });

  console.log(
    `[ESI] Market orders synced: ${total} upserted, ${deleteResult.deletedCount} stale deleted.`
  );
  return total;
}

// ─── LP offer sync ────────────────────────────────────────────────────────────

// Fetches LP store offers for every NPC corporation in our database and upserts
// them into the lp_offers collection.
// Not all 280 corps have LP stores — 404 means "no LP store", which we skip.
// Wrapped in singleFlight for the same reason as syncMarketOrders.
export function syncLpOffers(): Promise<number> {
  return singleFlight('lp-offers-sync', doSyncLpOffers);
}

async function doSyncLpOffers(): Promise<number> {
  console.log('[ESI] Syncing LP store offers...');

  // Load all corps we know about from the SDE seed
  const corps = await LpStoreRate.find({}, { corporationId: 1 }).lean();
  const corpIds = corps.map((c) => c.corporationId);

  let totalOffers = 0;
  let totalRemoved = 0;
  let corpsWithStores = 0;

  // Process in batches of LP_SYNC_BATCH_SIZE to avoid opening too many connections
  for (let i = 0; i < corpIds.length; i += LP_SYNC_BATCH_SIZE) {
    const batchIds = corpIds.slice(i, i + LP_SYNC_BATCH_SIZE);

    const results = await Promise.allSettled(
      batchIds.map((corpId) =>
        esiGet<EsiLpOffer[]>(`/loyalty/stores/${corpId}/offers/`)
      )
    );

    const writeBatch: Parameters<typeof LpOffer.bulkWrite>[0] = [];

    for (let j = 0; j < results.length; j++) {
      const result = results[j];
      const corpId = batchIds[j];

      if (result.status === 'rejected') {
        const err = result.reason as AxiosError;
        const status = err.response?.status;
        if (status === 404) {
          // No LP store for this corp — expected for most NPC corps
          continue;
        }
        // Unexpected error — log but continue with other corps
        console.warn(`[ESI] LP offers for corp ${corpId}: ${err.message}`);
        continue;
      }

      corpsWithStores++;
      const offers = result.value;

      for (const offer of offers) {
        writeBatch.push({
          updateOne: {
            filter: { corporationId: corpId, offerId: offer.offer_id },
            update: {
              $set: {
                corporationId: corpId,
                offerId: offer.offer_id,
                typeId: offer.type_id,
                quantity: offer.quantity,
                lpCost: offer.lp_cost,
                iskCost: offer.isk_cost,
                requiredItems: offer.required_items.map((r) => ({
                  typeId: r.type_id,
                  quantity: r.quantity,
                })),
              },
            },
            upsert: true,
          },
        });
      }

      // Remove offers CCP has taken out of this store. Only done for corps
      // ESI answered successfully (200) — the list we got is authoritative.
      // Corps that errored or 404'd are left alone, so a temporary ESI problem
      // can never wipe a store.
      writeBatch.push({
        deleteMany: {
          filter: {
            corporationId: corpId,
            offerId: { $nin: offers.map((o) => o.offer_id) },
          },
        },
      });
      totalOffers += offers.length;
    }

    if (writeBatch.length > 0) {
      const res = await LpOffer.bulkWrite(writeBatch, { ordered: false });
      totalRemoved += res.deletedCount;
    }

    // Small pause between batches
    if (i + LP_SYNC_BATCH_SIZE < corpIds.length) {
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  console.log(
    `[ESI] LP offers synced: ${totalOffers} offers from ${corpsWithStores} corporations` +
    (totalRemoved > 0 ? `, ${totalRemoved} discontinued offers removed.` : '.')
  );
  return totalOffers;
}
