// client.ts
// Base HTTP helper used by all API hooks.
//
// In development, Vite proxies /api → http://localhost:3000, so no CORS.
// In production, the backend serves the frontend from the same origin, also no CORS.
// Either way, we always use a relative path like '/api/settings'.

/**
 * Error thrown by apiFetch for non-2xx responses. Extends Error (so existing
 * `instanceof Error` / `.message` checks keep working) and adds the HTTP
 * status, so callers can react to specific cases such as 401 Not Authenticated.
 */
export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = 'ApiError';
  }
}

export async function apiFetch<T>(path: string, options?: RequestInit): Promise<T> {
  // Note the order: spread `options` FIRST, then build `headers`. If `headers`
  // came first, a caller passing its own headers would have them replace this
  // whole object via `...options` — silently dropping Content-Type.
  const res = await fetch(path, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...options?.headers,
    },
  });

  if (!res.ok) {
    // Try to get the error message from the backend response body
    const body = await res.json().catch(() => ({})) as { error?: string };
    throw new ApiError(res.status, body.error ?? `HTTP ${res.status}`);
  }

  return res.json() as Promise<T>;
}
