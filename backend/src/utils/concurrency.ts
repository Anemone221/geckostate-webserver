// concurrency.ts
// Small helpers for running async work with a cap on how much runs at once.

/**
 * Like `Promise.all(items.map(fn))`, but never runs more than `limit` calls at
 * the same time. Results come back in the same order as `items`.
 *
 * Why: firing hundreds of ESI requests at once (e.g. every page of Jita's
 * market orders) risks timeouts and burns through ESI's error budget if
 * something goes wrong. A small pool of "workers" pulling from a shared queue
 * keeps throughput high without the burst.
 *
 * If any call rejects, the returned promise rejects (same as Promise.all).
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  // Each worker repeatedly grabs the next unclaimed item until none are left.
  // JavaScript is single-threaded, so `nextIndex++` can't be claimed twice.
  async function worker(): Promise<void> {
    while (nextIndex < items.length) {
      const i = nextIndex++;
      results[i] = await fn(items[i]!, i);
    }
  }

  const workerCount = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: workerCount }, worker));
  return results;
}

// ─── Single-flight ────────────────────────────────────────────────────────────

const inFlight = new Map<string, Promise<unknown>>();

/**
 * Ensure only one run of `fn` per `key` happens at a time. If a run is already
 * in progress, callers get that same promise instead of starting a second run.
 *
 * Used for:
 *   - sync jobs — a slow market sync and the next cron tick (or a manual
 *     /api/sync call) won't run on top of each other
 *   - token refresh — two simultaneous ESI calls for one character trigger a
 *     single refresh, so CCP's refresh-token rotation can't leave us holding
 *     an already-replaced token
 */
export function singleFlight<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const existing = inFlight.get(key);
  if (existing) return existing as Promise<T>;

  const promise = fn().finally(() => inFlight.delete(key));
  inFlight.set(key, promise);
  return promise;
}

/** True while a singleFlight run for `key` is in progress. */
export function isInFlight(key: string): boolean {
  return inFlight.has(key);
}

/** Promise-based sleep. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
