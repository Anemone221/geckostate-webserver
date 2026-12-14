// constants.ts
// Shared constants used across the backend.
// Centralizes values that were previously defined in multiple files.

// ─── Batch sizes for MongoDB bulkWrite ───────────────────────────────────────

/** Default batch size for MongoDB bulkWrite operations (market orders, items, blueprints, corp data). */
export const BATCH_SIZE = 500;

/** Larger batch size for EveRef history imports (higher throughput, less granular progress). */
export const HISTORY_BATCH_SIZE = 1000;

/** Number of NPC corporations to sync LP offers for concurrently. */
export const LP_SYNC_BATCH_SIZE = 10;

// ─── ESI request limits ──────────────────────────────────────────────────────

/** Max ESI page requests in flight at once when fetching X-Pages endpoints. */
export const ESI_PAGE_CONCURRENCY = 10;

/**
 * ESI allows ~100 errors per rolling window before blocking us (HTTP 420).
 * When fewer than this many remain, new requests pause until the window resets.
 */
export const ESI_ERROR_LIMIT_THRESHOLD = 20;

/** How many times to retry a request that got 420 (error-limited) or 429 (rate-limited). */
export const ESI_MAX_RETRIES = 2;

/** Never wait longer than this for a single retry (keeps cron jobs from stalling for ages). */
export const ESI_MAX_RETRY_WAIT_MS = 5 * 60 * 1000;

/**
 * How many times to retry a GET that failed with a transient server/network
 * problem (500/502/503/504, timeout, connection reset). ESI hiccups like this
 * are common, and a full Jita sync makes ~400 requests — without retries, one
 * bad page out of 400 would throw away the whole sync.
 */
export const ESI_TRANSIENT_MAX_RETRIES = 3;

/** First wait before retrying a transient failure; doubles each attempt (2s, 4s, 8s). */
export const ESI_TRANSIENT_RETRY_BASE_MS = 2000;

/**
 * During a paginated sync, stop requesting more pages once this many have
 * failed (even after retries). At that point ESI is clearly having a bad time
 * and hammering it further would only burn our error budget.
 */
export const ESI_MAX_FAILED_PAGES = 10;

// ─── Market data freshness ───────────────────────────────────────────────────

/**
 * Market prices older than this are flagged as stale in the UI. The sync runs
 * every 15 minutes, so 30 minutes means at least one sync was missed.
 */
export const MARKET_DATA_STALE_MINUTES = 30;

// ─── ESI scopes ──────────────────────────────────────────────────────────────

/** ESI OAuth2 scopes requested during CCP SSO login. */
export const ESI_SCOPES = {
  PUBLIC_DATA:      'publicData',
  CORP_ORDERS:      'esi-markets.read_corporation_orders.v1',
  CORP_WALLETS:     'esi-wallet.read_corporation_wallets.v1',
  CORP_DIVISIONS:   'esi-corporations.read_divisions.v1',
  CORP_INDUSTRY:    'esi-industry.read_corporation_jobs.v1',
} as const;

// ─── Withdrawal categories ──────────────────────────────────────────────────

/** Valid categories for corporation withdrawal journal entries. */
export const WITHDRAWAL_CATEGORIES = [
  'lp_purchase',
  'private_sale',
  'investor_payout',
  'other',
] as const;

export type WithdrawalCategory = typeof WITHDRAWAL_CATEGORIES[number];

/** All scopes joined for the SSO authorization URL. */
export const ESI_SCOPES_STRING = Object.values(ESI_SCOPES).join(' ');

// ─── Rate limiting ───────────────────────────────────────────────────────────

export const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;  // 15 minutes
export const RATE_LIMIT_MAX = 500;                     // requests per window per IP

// ─── Session ─────────────────────────────────────────────────────────────────

export const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;  // 1 week

// ─── Volume averaging window ─────────────────────────────────────────────────

/**
 * How many days of market history the LP analysis averages to estimate daily
 * trading volume (→ Weekly Volume, Sell Cap/wk). A shorter window reacts faster
 * to in-game events that suddenly change demand; a longer one smooths out noise.
 */
export const VOLUME_WINDOW_OPTIONS = [3, 7, 30] as const;
export type VolumeWindowDays = typeof VOLUME_WINDOW_OPTIONS[number];
export const DEFAULT_VOLUME_WINDOW_DAYS: VolumeWindowDays = 7;
