// TanStack Query (approach B, ADR-022): useApiQueryScreen.ts. Two copies exist: apps/mobile and
// apps/mobile-herpetoverse, identical below the marker line.
// ---- shared below: keep identical in both copies ----
/**
 * One API GET on a screen, through TanStack Query, with the offline UX of the
 * A screens (`queryScreenState`): loading until this visit's request answers,
 * the copy + offline bar when it failed offline, "Not available offline"
 * when there's no copy, today's message for a server error.
 */
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { apiQueryOptions } from './api-query';
import { queryScreenState, type QueryScreenOptions, type QueryScreenState } from './screen-state';

export type ApiQueryScreen<T> = {
  state: QueryScreenState;
  data: T | undefined;
  /** Re-run the request (Retry, pull to refresh). Resolves when it settles. */
  refetch: () => Promise<unknown>;
};

/** `path` null = nothing to load yet (the screen stays loading). */
export function useApiQueryScreen<T>(path: string | null, opts: QueryScreenOptions = {}): ApiQueryScreen<T> {
  const q = useQuery({ ...apiQueryOptions<T>(path ?? ''), enabled: path !== null });
  // A visit starts when the screen first renders this path.
  const visit = useRef<{ path: string | null; at: number; shown: boolean }>({ path, at: Date.now(), shown: false });
  if (visit.current.path !== path) visit.current = { path, at: Date.now(), shown: false };
  const state = queryScreenState(
    {
      hasData: q.data !== undefined,
      dataUpdatedAt: q.dataUpdatedAt,
      error: q.error,
      errorUpdatedAt: q.errorUpdatedAt,
      fetching: q.isFetching,
      mountedAt: visit.current.at,
      dataWasShown: visit.current.shown,
    },
    opts,
  );
  // Remember that data was shown (not during render: the ref is read next render).
  const showingData = state.kind === 'data';
  useEffect(() => {
    if (showingData) visit.current.shown = true;
  }, [showingData]);
  return { state, data: q.data, refetch: q.refetch };
}
