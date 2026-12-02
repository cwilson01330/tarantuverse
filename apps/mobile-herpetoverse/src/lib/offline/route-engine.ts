// Offline mode (Herpetoverse mobile): route-engine.ts. Two copies exist: apps/mobile and
// apps/mobile-herpetoverse, identical below the marker line; pinned by
// apps/api/tests/test_offline_libs_in_sync.py. The allow-list is per app (routes.ts).
// ---- shared below: keep identical in both copies ----
/**
 * Route -> query-key matching engine for the offline read cache.
 *
 * Each app's routes.ts holds its own allow-list (RULES) and calls
 * `matchRequest`. Pure: no axios, no storage.
 *
 * A request is keyed only when it goes to the API: a relative URL (resolved
 * against the client's baseURL) or an absolute URL under `base`. An absolute
 * URL to any other host, or any absolute URL when no `base` is given, is
 * never keyed.
 */
import type { QueryKey } from './cache';

export type Params = Record<string, string>;

export type Rule = {
  /** Path after /api/v1, no trailing slash. `:id` matches one UUID-shaped segment. */
  path: string;
  /** Query params that change the response. Part of the key via `key`. */
  keep?: string[];
  /** Query params that are ignored (they only shift day boundaries). */
  drop?: string[];
  /** null = this combination is not cached. */
  key: (ids: string[], p: Params) => QueryKey | null;
};

export type CompiledRule = Rule & { re: RegExp };

// Ids are UUIDs. Requiring hex + dashes keeps route words such as
// "locations", "feeding-status", "search" or "match" from being read as ids.
const ID = '([0-9a-fA-F][0-9a-fA-F-]{7,})';

export function compileRules(rules: Rule[]): CompiledRule[] {
  return rules.map((r) => ({
    ...r,
    re: new RegExp('^' + r.path.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&').replace(/:id/g, ID) + '$'),
  }));
}

const ABSOLUTE = /^([a-z][a-z0-9+.-]*:)?\/\//i;

/** True for "https://host/..." and "//host/...". */
export function isAbsoluteUrl(url: string): boolean {
  return ABSOLUTE.test(url.trim());
}

function decode(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
}

/** Split "scheme://host" from the rest. null when not absolute. */
function splitOrigin(url: string): { origin: string; rest: string } | null {
  const m = /^((?:[a-z][a-z0-9+.-]*:)?\/\/[^/?#]*)(.*)$/i.exec(url);
  return m ? { origin: m[1].toLowerCase(), rest: m[2] } : null;
}

/**
 * Path below `base` for an absolute URL, or null when the URL is not under it
 * (other host, other port, other path prefix).
 */
function underBase(url: string, base: string): string | null {
  const u = splitOrigin(url);
  const b = splitOrigin(base.trim());
  if (!u || !b || u.origin !== b.origin) return null;
  const basePath = b.rest.replace(/[?#].*$/, '').replace(/\/+$/, '');
  if (!basePath) return u.rest;
  if (u.rest === basePath) return '';
  const next = u.rest.charAt(basePath.length);
  if (u.rest.startsWith(basePath) && (next === '/' || next === '?' || next === '#')) {
    return u.rest.slice(basePath.length);
  }
  return null;
}

/** Strip base, /api/v1, query and trailing slashes; query goes to params. */
function normalise(url: string, params: object | undefined, base: string | undefined): { path: string; params: Params } | null {
  let rest = url.trim();
  if (isAbsoluteUrl(rest)) {
    if (!base) return null;
    const below = underBase(rest, base);
    if (below === null) return null;
    rest = below;
  }
  const hash = rest.indexOf('#');
  if (hash >= 0) rest = rest.slice(0, hash);
  const q = rest.indexOf('?');
  const out: Params = {};
  if (q >= 0) {
    for (const pair of rest.slice(q + 1).split('&')) {
      if (!pair) continue;
      const eq = pair.indexOf('=');
      out[decode(eq < 0 ? pair : pair.slice(0, eq))] = eq < 0 ? '' : decode(pair.slice(eq + 1));
    }
    rest = rest.slice(0, q);
  }
  if (!rest.startsWith('/')) rest = `/${rest}`;
  rest = rest.replace(/^\/api\/v1(?=\/|$)/, '');
  rest = rest.replace(/\/+$/, '') || '/';
  if (params) {
    for (const [k, v] of Object.entries(params as Record<string, unknown>)) {
      if (v === undefined || v === null) continue;
      out[k] = String(v);
    }
  }
  return { path: rest, params: out };
}

/**
 * Key for a GET, or null when it is not cached. `base` = the API base URL
 * (the client's baseURL, e.g. "https://host/api/v1").
 */
export function matchRequest(
  rules: CompiledRule[],
  method: string,
  url: string,
  params?: object,
  base?: string,
): QueryKey | null {
  if (method.toUpperCase() !== 'GET') return null;
  const n = normalise(url, params, base);
  if (!n) return null;
  for (const r of rules) {
    const m = r.re.exec(n.path);
    if (!m) continue;
    const allowed = new Set([...(r.keep ?? []), ...(r.drop ?? [])]);
    // A param nobody declared might change the response: don't cache it
    // under a key that would hand the wrong copy back later.
    if (Object.keys(n.params).some((k) => !allowed.has(k))) return null;
    const kept: Params = {};
    for (const k of r.keep ?? []) if (k in n.params) kept[k] = n.params[k];
    return r.key(m.slice(1), kept);
  }
  return null;
}

/** "true" / "1" query values. */
export const truthy = (v: string | undefined) => v === 'true' || v === '1';

/** Appends ['collection', ownerId] when reading a collection shared with you. */
export const withCollection = (base: (string | number)[], p: Params): QueryKey =>
  p.collection ? [...base, 'collection', p.collection] : base;
