// sync.ts
// React Query hook for GET /api/sync/status — how fresh the market prices are.
//
// Polled every minute so the "Prices as of" badge stays current. When a new
// sync lands (pricesAsOf moves forward), every query built on market prices is
// refetched, so tables never keep showing numbers from the previous snapshot.

import { useEffect, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from './client';

export interface MarketFreshness {
  regionId:            number;
  pricesAsOf:          string | null;   // ISO time prices were last confirmed current
  ageMinutes:          number | null;
  state:               'fresh' | 'stale' | 'never';
  staleAfterMinutes:   number;
  lastAttemptAt:       string | null;
  lastError:           string | null;
  lastErrorAt:         string | null;
  consecutiveFailures: number;
  lastPagesTotal:      number | null;
  lastPagesFailed:     number | null;
}

export interface SyncStatusResponse {
  market: MarketFreshness;
}

const POLL_MS = 60 * 1000;

// Query key prefixes whose data is calculated from market prices
const PRICE_BASED_KEYS = [['lp', 'analysis'], ['manufacturing'], ['market-depth']];

export function useSyncStatus(enabled: boolean) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ['sync', 'status'],
    queryFn:  () => apiFetch<SyncStatusResponse>('/api/sync/status'),
    enabled,
    refetchInterval: POLL_MS,
    staleTime: 0,
  });

  // Refresh price-based data when a newer snapshot arrives
  const pricesAsOf = query.data?.market.pricesAsOf ?? null;
  const previous = useRef<string | null>(null);
  useEffect(() => {
    if (pricesAsOf && previous.current && pricesAsOf !== previous.current) {
      for (const queryKey of PRICE_BASED_KEYS) {
        void queryClient.invalidateQueries({ queryKey });
      }
    }
    previous.current = pricesAsOf;
  }, [pricesAsOf, queryClient]);

  return query;
}
