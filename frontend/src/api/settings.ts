import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from './client';

export interface Settings {
  brokerFeePct:       number;
  salesTaxPct:        number;
  weeklyVolumePct:    number;
  logisticsCostPerM3: number;
  /** Days of market history averaged for daily volume (see VolumeWindowToggle) */
  volumeWindowDays:   VolumeWindowDays;
}

/** Allowed volume averaging windows, in days. Must match backend constants.ts. */
export const VOLUME_WINDOW_OPTIONS = [30, 7, 3] as const;
export type VolumeWindowDays = typeof VOLUME_WINDOW_OPTIONS[number];
export const DEFAULT_VOLUME_WINDOW_DAYS: VolumeWindowDays = 7;

export function useSettings() {
  return useQuery({
    queryKey: ['settings'],
    queryFn:  () => apiFetch<Settings>('/api/settings'),
  });
}

export function useUpdateSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (updates: Partial<Settings>) =>
      apiFetch<Settings>('/api/settings', {
        method: 'PUT',
        body:   JSON.stringify(updates),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['settings'] });
      // LP numbers are computed server-side from these settings (taxes,
      // volume %, volume window) — refetch them so the tables update.
      void queryClient.invalidateQueries({ queryKey: ['lp', 'analysis'] });
    },
  });
}
