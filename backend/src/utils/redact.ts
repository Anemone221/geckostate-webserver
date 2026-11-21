// redact.ts
// Helpers for keeping secrets out of log output.

/**
 * Mask the password in a MongoDB connection string so it's safe to log.
 *   mongodb://user:secret@host/db  →  mongodb://user:****@host/db
 * URIs without credentials are returned unchanged.
 */
export function redactMongoUri(uri: string): string {
  return uri.replace(/\/\/([^:/@]+):[^@]*@/, '//$1:****@');
}
