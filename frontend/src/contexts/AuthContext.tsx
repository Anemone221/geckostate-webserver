// AuthContext.tsx
// Provides authentication state to the entire app.
//
// The data itself comes from React Query hooks in api/auth.ts:
//   useMe()          — GET /api/auth/me          (active character, or null)
//   useCharacters()  — GET /api/auth/characters  (all characters on the account)
// This context just wraps them in a simple useAuth() API.
//
// Provides actions:
//   login()              — navigates to /api/auth/login (starts SSO flow)
//   logout()             — POSTs to /api/auth/logout, clears cached data
//   addCharacter()       — same as login(), but adds a new character to the existing account
//   switchCharacter(id)  — PUTs to /api/auth/switch/:id, switches active character

import {
  createContext,
  useContext,
  useCallback,
  type ReactNode,
} from 'react';
import { useQueryClient, type Query } from '@tanstack/react-query';
import {
  useMe,
  useCharacters,
  useSwitchCharacterMutation,
  useLogoutMutation,
  AUTH_KEYS,
  type Character,
} from '../api/auth';

interface AuthContextValue {
  /** The active logged-in character, or null if not authenticated */
  character:       Character | null;
  /** All characters on this account */
  characters:      Character[];
  /** True while the initial /me check is in progress */
  isLoading:       boolean;
  /** Redirect to CCP SSO login page */
  login:           () => void;
  /** Destroy server session and clear local state */
  logout:          () => void;
  /** Add another character to the current account (redirects to SSO) */
  addCharacter:    () => void;
  /** Switch active character (same account) */
  switchCharacter: (characterId: number) => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

/** True for every query that is NOT an auth query (i.e. per-character data). */
const isNotAuthQuery = (q: Query) => q.queryKey[0] !== 'auth';

export function AuthProvider({ children }: { children: ReactNode }) {
  // React Query's cache holds per-character data (settings/taxes, LP analysis,
  // corp trading...). Query keys don't include the character ID, so whenever the
  // active character changes we must drop that data — otherwise pages keep
  // showing the previous character's numbers until they go stale (5 min).
  const queryClient = useQueryClient();

  const meQuery = useMe();
  const character = meQuery.data ?? null;
  const charactersQuery = useCharacters(character !== null);

  const switchMutation = useSwitchCharacterMutation();
  const logoutMutation = useLogoutMutation();

  const login = useCallback(() => {
    // Navigate the full page to the backend login route, which redirects to CCP
    window.location.href = '/api/auth/login';
  }, []);

  const addCharacter = useCallback(() => {
    // Same as login — the backend callback sees session.accountId and adds
    // the new character to the existing account
    window.location.href = '/api/auth/login';
  }, []);

  const logout = useCallback(async () => {
    try {
      await logoutMutation.mutateAsync();
    } catch {
      // Even if the request fails, clear local state
    }
    // Drop all per-character data, then mark the user as logged out.
    // (The auth queries are updated in place rather than removed, so the
    // components watching them re-render immediately.)
    queryClient.removeQueries({ predicate: isNotAuthQuery });
    queryClient.setQueryData(AUTH_KEYS.me, null);
    queryClient.setQueryData(AUTH_KEYS.characters, []);
  }, [logoutMutation, queryClient]);

  const switchCharacter = useCallback(async (targetId: number) => {
    try {
      await switchMutation.mutateAsync(targetId);
    } catch {
      return; // switch failed — keep everything as it was
    }
    // Refetch who's active (+ the active flags on the character list)...
    await queryClient.invalidateQueries({ queryKey: ['auth'] });
    // ...and throw away the old character's data, refetching what's on screen.
    // resetQueries (unlike invalidateQueries) clears the data immediately, so
    // stale numbers are never shown while refetching.
    await queryClient.resetQueries({ predicate: isNotAuthQuery });
  }, [switchMutation, queryClient]);

  return (
    <AuthContext.Provider value={{
      character,
      characters: charactersQuery.data ?? [],
      isLoading:  meQuery.isPending,
      login, logout, addCharacter, switchCharacter,
    }}>
      {children}
    </AuthContext.Provider>
  );
}

/**
 * Hook to access the auth context. Must be used inside an <AuthProvider>.
 */
export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return ctx;
}
