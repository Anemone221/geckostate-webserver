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
  ESI_TRANSIENT_MAX_RETRIES,
  ESI_TRANSIENT_RETRY_BASE_MS,
  ESI_MAX_FAILED_PAGES,
} from '../constants';
import { mapWithConcurrency, singleFlight, sleep } from '../utils/concurrency';
import {
  marketSyncKey, recordSyncAttempt, recordSyncSuccess, recordSyncFailure,
} from './sync-status.service';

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

type RetryableConfig = InternalAxiosRequestConfig & {
  _esiRetryCount?:          number;   // 420/429 retries used
  _esiTransientRetryCount?: number;   // 5xx/network retries used
};

/**
 * Retry timing for transient failures. A mutable object (not a constant) only
 * so tests can set the wait to 0 instead of really sleeping.
 */
export const esiRetryTiming = { transientBaseMs: ESI_TRANSIENT_RETRY_BASE_MS };

const TRANSIENT_STATUSES = new Set([500, 502, 503, 504]);
const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'EPIPE', 'ERR_NETWORK',
]);

/**
 * A failure that's likely to work if we simply try again: ESI's servers
 * hiccupped (5xx) or the connection dropped/timed out. Only GETs are retried —
 * they don't change anything, so repeating one is always safe.
 */
function isTransientFailure(err: AxiosError, cfg: InternalAxiosRequestConfig): boolean {
  if ((cfg.method ?? 'get').toLowerCase() !== 'get') return false;
  if (err.response) return TRANSIENT_STATUSES.has(err.response.status);
  return err.code !== undefined && TRANSIENT_NETWORK_CODES.has(err.code);
}

/** How long to wait before retrying a 420/429 response. */
function retryWaitMs(res: AxiosResponse): number {
  const retryAfter = headerInt(res.headers as Headers, 'retry-after');
  if (retryAfter !== null) return retryAfter * 1000;
  if (res.status === 420 && errorLimit.resetAt > Date.now()) {
    return errorLimit.resetAt - Date.now() + 1000;
  }
  return 60_000;
}

// After each response: track the error limit, and retry what's worth retrying.
//   420 = "error limited" (we made too many errors recently)
//   429 = "rate limited"  (CCP's per-route request budgets, e.g. corp wallets)
//   5xx / timeouts / dropped connections = transient — back off and try again
esiHttp.interceptors.response.use(
  (res) => {
    recordErrorLimit(res.headers as Headers);
    return res;
  },
  async (err: AxiosError) => {
    const res = err.response;
    if (res) recordErrorLimit(res.headers as Headers);

    const cfg = err.config as RetryableConfig | undefined;
    if (!cfg) throw err;

    // ── Transient server/network failure: exponential backoff (2s, 4s, 8s) ──
    if (isTransientFailure(err, cfg)) {
      const attempt = cfg._esiTransientRetryCount ?? 0;
      if (attempt >= ESI_TRANSIENT_MAX_RETRIES) throw err;

      cfg._esiTransientRetryCount = attempt + 1;
      const waitMs = esiRetryTiming.transientBaseMs * 2 ** attempt;
      console.warn(
        `[ESI] ${res ? `HTTP ${res.status}` : err.code} on ${cfg.url} — retrying in ` +
        `${Math.ceil(waitMs / 1000)}s (attempt ${attempt + 1}/${ESI_TRANSIENT_MAX_RETRIES}).`
      );
      await sleep(waitMs);
      return esiHttp.request(cfg);
    }

    if (!res || (res.status !== 420 && res.status !== 429)) throw err;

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

/** Result of esiForEachPageIfChanged. */
export interface PagedRunResult {
  /** 'unchanged' = ESI says nothing changed since our last complete run (no pages processed) */
  status:       'unchanged' | 'complete' | 'partial';
  totalPages:   number;
  /** Page numbers that could not be fetched or processed, even after retries */
  failedPages:  number[];
  /** Pages skipped because too many had already failed */
  skippedPages: number;
  /** First error seen, for the sync status record */
  firstError:   string | null;
  /**
   * True when every page came from the same ESI snapshot (same Last-Modified).
   * ESI refreshes market data every ~5 minutes; a sync that straddles a refresh
   * can miss orders that moved between pages, so the caller shouldn't treat
   * "not seen this run" as "gone" when this is false.
   */
  consistent:   boolean;
}

/**
 * Walk every page of a huge public paginated endpoint (a region's market
 * orders: 400+ pages, 400k+ rows), handing each page to `onPage` as it
 * arrives — but ONLY if ESI says the data changed since the last complete run.
 *
 * Compared with fetching everything into one array first:
 *   - Memory: one page (~1000 rows) per worker, not the whole region
 *   - Resilience: a page that still fails after retries is recorded and the
 *     rest keep going, instead of one bad page throwing away the whole run
 *
 * The ETag/expiry is remembered only after a complete, consistent run, so a
 * partial or failed run is always redone in full next time instead of being
 * mistaken for "unchanged".
 */
export async function esiForEachPageIfChanged<T>(
  path: string,
  params: Record<string, unknown>,
  onPage: (rows: T[], page: number) => Promise<void>,
): Promise<PagedRunResult> {
  const fullParams = { datasource: 'tranquility', ...params };
  const cacheKey = buildCacheKey(path, fullParams) + ':paginated-meta';
  const cached = cacheGet(cacheKey);

  const unchanged: PagedRunResult = {
    status: 'unchanged', totalPages: 0, failedPages: [], skippedPages: 0,
    firstError: null, consistent: true,
  };

  // CCP compliance: never re-request before Expires
  if (cached && cached.expiresAt > Date.now()) return unchanged;

  const headers: Record<string, string> = {};
  if (cached?.etag) headers['If-None-Match'] = cached.etag;

  // Page 1 decides everything (changed? how many pages?) — if it fails, the
  // whole run fails and the error propagates to the caller.
  const first = await esiHttp.get<T[]>(path, {
    params: { ...fullParams, page: 1 },
    headers,
    validateStatus: isOkOrNotModified,
  });
  const expiresAt = parseExpiry(first.headers as Headers);

  if (first.status === 304 && cached) {
    cached.expiresAt = expiresAt;
    return unchanged;
  }

  const totalPages   = parseInt(String(first.headers['x-pages'] ?? '1'), 10) || 1;
  const snapshotMark = String(first.headers['last-modified'] ?? '');
  const failedPages: number[] = [];
  let skippedPages = 0;
  let firstError: string | null = null;
  let consistent = true;

  const fail = (page: number, err: unknown) => {
    failedPages.push(page);
    if (!firstError) {
      firstError = `page ${page}: ${err instanceof Error ? err.message : String(err)}`;
    }
  };

  try {
    await onPage(first.data, 1);
  } catch (err) {
    fail(1, err);
  }

  const pageNumbers = Array.from({ length: Math.max(0, totalPages - 1) }, (_, i) => i + 2);
  await mapWithConcurrency(pageNumbers, ESI_PAGE_CONCURRENCY, async (page) => {
    // ESI is clearly struggling — stop asking rather than burn the error budget
    if (failedPages.length >= ESI_MAX_FAILED_PAGES) {
      skippedPages++;
      return;
    }
    try {
      const res = await esiHttp.get<T[]>(path, { params: { ...fullParams, page } });
      if (String(res.headers['last-modified'] ?? '') !== snapshotMark) consistent = false;
      await onPage(res.data, page);
    } catch (err) {
      fail(page, err);   // after the interceptor's retries — give up on this page only
    }
  });

  const complete = failedPages.length === 0 && skippedPages === 0;
  if (complete && consistent) {
    cacheSet(cacheKey, {
      etag: (first.headers['etag'] as string | undefined) ?? '',
      data: null,
      expiresAt,
    });
  }

  return {
    status: complete ? 'complete' : 'partial',
    totalPages,
    failedPages: failedPages.sort((a, b) => a - b),
    skippedPages,
    firstError,
    consistent,
  };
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

/** Upsert one ESI page of orders, stamped with this run's snapshotTime. */
async function writeOrderPage(orders: EsiOrder[], regionId: number, snapshotTime: Date): Promise<void> {
  for (let i = 0; i < orders.length; i += BATCH_SIZE) {
    const ops = orders.slice(i, i + BATCH_SIZE).map((order) => ({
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
    }));
    await MarketOrder.bulkWrite(ops, { ordered: false });
  }
}

// How a run ends:
//   unchanged            → DB already matches ESI. Success, nothing written.
//   complete+consistent  → every order written; orders we didn't see are gone
//                          from the market, so delete them. Success.
//   complete, mixed snap → every page written but ESI refreshed mid-run, so an
//                          order may have moved pages and been missed. Prices
//                          are fresh (success) but skip the delete this time.
//   partial              → some pages failed even after retries. The pages we
//                          got are written (better than nothing), but we do NOT
//                          delete and do NOT move "prices as of" forward — the
//                          UI keeps showing the age of the last complete sync,
//                          plus the error.
//   page 1 failed        → nothing written; failure recorded; error rethrown.
async function doSyncMarketOrders(regionId: number): Promise<number> {
  const statusKey = marketSyncKey(regionId);
  const startedAt = Date.now();
  console.log(`[ESI] Syncing market orders for region ${regionId}...`);
  await recordSyncAttempt(statusKey);

  // Stamp every order written this run. Set BEFORE fetching, so anything
  // written by this run is >= it and anything older is from a previous run.
  const snapshotTime = new Date();
  let written = 0;

  let result: PagedRunResult;
  try {
    result = await esiForEachPageIfChanged<EsiOrder>(
      `/markets/${regionId}/orders/`,
      { order_type: 'all' },
      async (orders) => {
        await writeOrderPage(orders, regionId, snapshotTime);
        written += orders.length;
      },
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await recordSyncFailure(statusKey, `page 1: ${message}`);
    throw err;
  }

  const stats = {
    durationMs:  Date.now() - startedAt,
    rowsWritten: written,
    pagesTotal:  result.totalPages,
    pagesFailed: result.failedPages.length + result.skippedPages,
  };

  if (result.status === 'unchanged') {
    console.log(`[ESI] Market orders for region ${regionId} unchanged since last sync — skipping.`);
    await recordSyncSuccess(statusKey);
    return 0;
  }

  if (result.status === 'partial') {
    const message =
      `${stats.pagesFailed} of ${result.totalPages} pages failed — first error: ${result.firstError}`;
    console.error(`[ESI] Market sync PARTIAL for region ${regionId}: ${written} orders written; ${message}`);
    await recordSyncFailure(statusKey, message, stats);
    return written;
  }

  let deleted = 0;
  if (result.consistent) {
    // Orders not seen this run were filled/cancelled/expired — remove them
    const deleteResult = await MarketOrder.deleteMany({
      regionId,
      snapshotTime: { $lt: snapshotTime },
    });
    deleted = deleteResult.deletedCount;
  } else {
    console.warn(
      '[ESI] ESI refreshed its market data mid-sync — keeping unseen orders until the next full run.'
    );
  }

  await recordSyncSuccess(statusKey, stats);
  console.log(
    `[ESI] Market orders synced in ${Math.round(stats.durationMs / 1000)}s: ` +
    `${written} upserted across ${result.totalPages} pages, ${deleted} stale deleted.`
  );
  return written;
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
