// usePersistedSet.ts
// A Set held in React state and mirrored to localStorage, so things like
// "which corps are collapsed" survive a page refresh.
//
// localStorage can be unavailable (private browsing, blocked storage) — every
// read and write is wrapped in try/catch so the page still works without it.

import { useState, useEffect, useCallback } from 'react';

export function usePersistedSet<T extends string | number>(storageKey: string) {
  const [set, setSet] = useState<Set<T>>(() => {
    try {
      const stored = localStorage.getItem(storageKey);
      return stored ? new Set(JSON.parse(stored) as T[]) : new Set<T>();
    } catch {
      return new Set<T>();
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify([...set]));
    } catch {
      // Storage unavailable — the in-memory state still works
    }
  }, [storageKey, set]);

  /** Add the value if missing, remove it if present. */
  const toggle = useCallback((value: T) => {
    setSet((prev) => {
      const next = new Set(prev);
      if (next.has(value)) next.delete(value); else next.add(value);
      return next;
    });
  }, []);

  return [set, toggle] as const;
}
