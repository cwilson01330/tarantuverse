/**
 * Per-screen offline state (spec 2026-12-01, section 9 call 4).
 *
 * When a GET is answered from the read cache, apiClient resolves it with
 * `response.fromCache = { at }` (see src/services/api.ts). Screens read that
 * from the RESOLVED value, never from the error path: Home, Collection and
 * Feeding Day swallow request errors, so a cached answer looks like success.
 *
 * Many screens read through helpers that return `response.data` rather than
 * the response, so the cached data object is tagged as well; `cacheAtOf`
 * accepts either.
 *
 * A screen shows the offline bar while ANY of its data on display came from
 * the cache, with the age of the OLDEST piece. One fresh request elsewhere
 * doesn't clear it; a full reload where nothing came from the cache does.
 */
// ---- shared below: keep identical in both copies ----
import { useCallback, useRef, useState } from 'react';

const cachedData = new WeakMap<object, number>();

/** Called by apiClient when it serves a cached copy. */
export function tagFromCache(data: unknown, at: number): void {
  if (data !== null && typeof data === 'object') cachedData.set(data, at);
}

/**
 * When the value came from the read cache, the time that copy was loaded
 * (epoch ms); otherwise null. Accepts an axios response or its `data`.
 */
export function cacheAtOf(value: unknown): number | null {
  if (value === null || typeof value !== 'object') return null;
  const fromCache = (value as { fromCache?: { at?: unknown } }).fromCache;
  if (fromCache && typeof fromCache.at === 'number') return fromCache.at;
  return cachedData.get(value) ?? null;
}

/**
 * For helpers that reshape what they read (filter, map): returns `to`, tagged
 * with `from`'s cache time when `from` came from the cache.
 */
export function keepCacheTag<T>(from: unknown, to: T): T {
  const at = cacheAtOf(from);
  if (at !== null) tagFromCache(to, at);
  return to;
}

/** Oldest cache time among the values, or null when none came from the cache. */
export function oldestCacheAt(values: readonly unknown[]): number | null {
  let oldest: number | null = null;
  for (const v of values) {
    const at = cacheAtOf(v);
    if (at !== null && (oldest === null || at < oldest)) oldest = at;
  }
  return oldest;
}

export type ScreenOffline = {
  /** Record that a piece on display came from the cache, loaded at `at`. */
  markFromCache(at: number): void;
  /**
   * A full reload finished: everything on display is fresh (nothing from the
   * cache) unless the marks that follow say otherwise. Records when this
   * screen last loaded successfully.
   *
   * `keptOld: true` = the reload failed OFFLINE for a piece that was already
   * on screen and there was no cached copy to replace it, so the old data
   * stays. The bar then shows that data's true age (the last successful
   * load) instead of hiding. Ignored when nothing has loaded yet.
   */
  reset(opts?: { keptOld?: boolean }): void;
  /** Oldest cached piece on display, or null when the bar is hidden. */
  offlineSince: number | null;
};

export function useScreenOffline(): ScreenOffline {
  const [offlineSince, setOfflineSince] = useState<number | null>(null);
  // When this screen's data was last loaded successfully (epoch ms).
  const lastLoadedAt = useRef<number | null>(null);
  const markFromCache = useCallback((at: number) => {
    setOfflineSince((prev) => (prev === null || at < prev ? at : prev));
  }, []);
  const reset = useCallback((opts?: { keptOld?: boolean }) => {
    if (opts?.keptOld && lastLoadedAt.current !== null) {
      markFromCache(lastLoadedAt.current);
      return;
    }
    lastLoadedAt.current = Date.now();
    setOfflineSince(null);
  }, [markFromCache]);
  return { markFromCache, reset, offlineSince };
}

/**
 * Mark every value that came from the cache (responses or data). Call after a
 * partial refresh; after a FULL load call `offline.reset()` first, in the same
 * tick, so the bar never flickers off while old data is still showing.
 */
export function markCached(offline: Pick<ScreenOffline, 'markFromCache'>, ...values: unknown[]): void {
  const at = oldestCacheAt(values);
  if (at !== null) offline.markFromCache(at);
}
