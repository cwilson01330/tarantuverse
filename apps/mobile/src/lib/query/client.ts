/**
 * The app's one TanStack Query client and its on-phone persistence
 * (ADR-022, docs/design/ADR-022-data-layer.md). Tarantuverse mobile.
 *
 * Pilot: only the invert care sheet (app/invert-species/[id].tsx) reads
 * through it. Its defaults are chosen so nothing changes for a keeper with a
 * connection: no retries (the A layer already retries a dropped GET once), no
 * refetch on focus or reconnect, and the request goes through `apiClient`.
 * `networkMode: 'always'` leaves offline decisions to the A layer instead of
 * TanStack's own online detection.
 *
 * Persisted: only `['invert-species', id]` (isPersistedQueryKey), under the
 * AsyncStorage key `rq_cache_v1`, for the signed-in account only. Cleared
 * with the A read cache on sign-out, account deletion and a forced sign-out
 * (clearOfflineCache in src/services/api.ts calls clearQueryCache).
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { QueryClient, type QueryKey } from '@tanstack/react-query';
import type { PersistQueryClientProviderProps } from '@tanstack/react-query-persist-client';
import { offlineAccountId, onOfflineCacheCleared } from '../../services/api';
import {
  RQ_CACHE_KEY,
  RQ_MAX_AGE_MS,
  RQ_PERSIST_BUSTER,
  bumpClearGeneration,
  createAccountPersister,
  persistQueryFilter,
  type QueryKVStorage,
} from './persist';

/** The queries kept on the phone between launches (the pilot only). */
export function isPersistedQueryKey(key: QueryKey): boolean {
  return key.length === 2 && key[0] === 'invert-species' && typeof key[1] === 'string';
}

export function createAppQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
        networkMode: 'always',
        // Must be at least the persisted max age, or a restored copy is
        // dropped from memory (and from the next save) after 5 minutes.
        gcTime: RQ_MAX_AGE_MS,
      },
      mutations: { retry: false, networkMode: 'always' },
    },
  });
}

export const queryClient = createAppQueryClient();

export function createPersistOptions(
  storage: QueryKVStorage,
  accountId: () => Promise<string | null>,
): PersistQueryClientProviderProps['persistOptions'] {
  return {
    persister: createAccountPersister({ storage, accountId }),
    buster: RQ_PERSIST_BUSTER,
    maxAge: RQ_MAX_AGE_MS,
    dehydrateOptions: {
      shouldDehydrateQuery: persistQueryFilter(isPersistedQueryKey),
      shouldDehydrateMutation: () => false,
    },
  };
}

export const persistOptions = createPersistOptions(AsyncStorage, offlineAccountId);

/** Forget every query, in memory and on the phone. Never throws. */
export async function clearQueryCache(client: QueryClient = queryClient, storage: QueryKVStorage = AsyncStorage): Promise<void> {
  // First: saves already queued must not write after this point (same-account sign-back-in).
  bumpClearGeneration();
  try {
    client.clear();
  } catch {
    /* nothing held */
  }
  try {
    await storage.removeItem(RQ_CACHE_KEY);
  } catch {
    /* the per-account check on restore still refuses another account's copy */
  }
}

// Whenever the A read cache is cleared for an account (sign-out, account
// deletion, 401), the query cache goes with it.
onOfflineCacheCleared(() => clearQueryCache());
