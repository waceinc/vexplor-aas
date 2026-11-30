/**
 * vexplor.connect/1 scopes on AAS Studio — which requests a `vct_` token may make.
 *
 *     aas:read     GET /packages · GET /packages/:id/api/v3.0/** (Part 2 reads)
 *     values:read  GET /packages/:id/values · GET /packages/:id/live
 *     events:read  GET /integrations/events
 *
 * Important: the check splits and decodes the path exactly like the router (router.ts) — empty segments dropped, each
 *    segment URI-decoded — so a path this table opens is the path the router serves, and a spelling the router reads
 *    differently cannot slip through. A segment that does not decode is refused.
 * Important: it runs on the canonical path (api.ts rewrites `/api/v3/` to `/api/v3.0/` first), so both Part 2 spellings
 *    are the same scope.
 */
export const CONNECT_SCOPES = ['aas:read', 'values:read', 'events:read'] as const;
export type ConnectScope = (typeof CONNECT_SCOPES)[number];

export function isConnectScope(value: unknown): value is ConnectScope {
  return typeof value === 'string' && (CONNECT_SCOPES as readonly string[]).includes(value);
}

/** The scopes in the table's order, without duplicates */
export function orderScopes(scopes: readonly ConnectScope[]): ConnectScope[] {
  return CONNECT_SCOPES.filter((scope) => scopes.includes(scope));
}

function segmentsOf(path: string): string[] | undefined {
  try {
    return path
      .split('/')
      .filter((segment) => segment !== '')
      .map((segment) => decodeURIComponent(segment));
  } catch {
    return undefined;
  }
}

/** The scope a read of this path needs, or undefined when no scope opens it */
export function scopeForPath(path: string): ConnectScope | undefined {
  const parts = segmentsOf(path);
  if (!parts || parts.length === 0) return undefined;
  if (parts[0] === 'packages') {
    if (parts.length === 1) return 'aas:read';
    if (parts.length >= 4 && parts[2] === 'api' && parts[3] === 'v3.0') return 'aas:read';
    if (parts.length === 3 && (parts[2] === 'values' || parts[2] === 'live')) return 'values:read';
    return undefined;
  }
  if (parts.length === 2 && parts[0] === 'integrations' && parts[1] === 'events') return 'events:read';
  return undefined;
}
