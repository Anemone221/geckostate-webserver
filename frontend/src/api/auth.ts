// auth.ts
// React Query hooks for the CCP SSO session (/api/auth/*).
//
// AuthContext wraps these so the rest of the app keeps using useAuth().
// Query keys all start with 'auth' — AuthContext relies on that to keep the
// auth queries alive while wiping per-character data on switch/logout.

import { useQuery, useMutation } from '@tanstack/react-query';
import { apiFetch, ApiError } from './client';

export interface Character {
  characterId:    number;
  characterName:  string;
  corporationId?: number;
  scopes?:        string[];
  active?:        boolean;
}

export const AUTH_KEYS = {
  me:         ['auth', 'me'] as const,
  characters: ['auth', 'characters'] as const,
};

/**
 * The active character, or null when not logged in.
 * A 401 is the normal "logged out" answer, so it becomes `null`, not an error.
 */
export function useMe() {
  return useQuery({
    queryKey: AUTH_KEYS.me,
    queryFn: async (): Promise<Character | null> => {
      try {
        return await apiFetch<Character>('/api/auth/me');
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) return null;
        throw err;
      }
    },
    retry: false,
  });
}

/** All characters on the current account. Only runs while logged in. */
export function useCharacters(enabled: boolean) {
  return useQuery({
    queryKey: AUTH_KEYS.characters,
    queryFn:  () => apiFetch<Character[]>('/api/auth/characters'),
    enabled,
  });
}

export function useSwitchCharacterMutation() {
  return useMutation({
    mutationFn: (characterId: number) =>
      apiFetch<{ ok: boolean; characterId: number }>(`/api/auth/switch/${characterId}`, {
        method: 'PUT',
      }),
  });
}

export function useLogoutMutation() {
  return useMutation({
    mutationFn: () => apiFetch<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  });
}
