// TanStack Query (approach B, ADR-022): api-query.ts. Two copies exist: apps/mobile and
// apps/mobile-herpetoverse, identical below the marker line.
// ---- shared below: keep identical in both copies ----
/**
 * `useQuery` options for one API GET.
 *
 * Key: the SAME key the offline read cache uses for that GET
 * (`keyForRequest` in src/lib/offline/routes.ts), so A and B share one
 * naming. Never hand-type a key for an API GET.
 *
 * Fetch: through the existing `apiClient`, so the A interceptors still apply
 * (token, 401 sign-out, Simulate offline, the one retry of a dropped GET, and
 * the read-cache fallback). The request is the same one the screen sent
 * before. When the A cache answered (the phone is offline), its copy is put
 * into the query with ITS load time and the fetch fails as offline, so the
 * screen shows that copy with a true age, and a newer copy already held by the
 * query is never replaced by an older one.
 */
import type { QueryFunctionContext, QueryKey } from '@tanstack/react-query';
import { apiClient, API_BASE } from '../../services/api';
import { keyForRequest } from '../offline/routes';
import { cacheAtOf } from '../offline/state';
import { OfflineCopyError } from './screen-state';

/**
 * Query key for a GET path below /api/v1 (e.g. `/invert-species/${id}`).
 * A path routes.ts doesn't know (say an id that isn't UUID-shaped) gets
 * ['api', path]: still unique, never persisted, never in the A cache.
 */
export function apiQueryKey(path: string): QueryKey {
  return (keyForRequest('GET', path, undefined, API_BASE) as QueryKey | null) ?? ['api', path];
}

export function apiQueryOptions<T>(path: string) {
  return {
    queryKey: apiQueryKey(path),
    queryFn: async ({ client, queryKey }: QueryFunctionContext): Promise<T> => {
      const res = await apiClient.get<T>(path);
      const at = cacheAtOf(res);
      if (at === null) return res.data;
      const held = client.getQueryState(queryKey);
      if (!held || held.data === undefined || held.dataUpdatedAt < at) {
        client.setQueryData(queryKey, res.data, { updatedAt: at });
      }
      throw new OfflineCopyError(at);
    },
  };
}
