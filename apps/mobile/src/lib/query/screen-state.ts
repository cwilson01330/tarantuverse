// TanStack Query (approach B, ADR-022): screen-state.ts. Two copies exist: apps/mobile and
// apps/mobile-herpetoverse, identical below the marker line.
// ---- shared below: keep identical in both copies ----
/**
 * What a screen reading one `useQuery` shows, as a pure function of the
 * query's state. Keeps the offline UX of the A screens (spec 2026-12-01
 * section 4): the screen's own copy with the offline bar and its age, "Not
 * available offline" when there is none, and today's message for a real
 * server error. Never both bars.
 *
 * Online it behaves like the screens did before TanStack Query: a loading
 * state until THIS visit's request has answered, even when a persisted copy
 * exists (that copy is only shown when the request failed offline).
 */
import { isOfflineError } from '../offline/detect';

/** Thrown by the query function when the A read cache answered (api-query.ts). */
export class OfflineCopyError extends Error {
  readonly offlineCopy = true;
  constructor(readonly at: number) {
    super('Offline: answered from the copy on this phone');
    this.name = 'OfflineCopyError';
  }
}

/** True when a query failed because the phone is offline (or Simulate offline). */
export function isOfflineQueryError(err: unknown): boolean {
  if (err instanceof OfflineCopyError) return true;
  if (err !== null && typeof err === 'object' && (err as { offlineCopy?: unknown }).offlineCopy === true) return true;
  return isOfflineError(err);
}

export type QueryScreenInput = {
  /** The query holds data (fresh, persisted, or the A cache's copy). */
  hasData: boolean;
  /** When that data was loaded from the server (epoch ms; 0 = never). */
  dataUpdatedAt: number;
  /** The latest fetch's error, or null when it succeeded / none finished. */
  error: unknown;
  /** When that error happened (epoch ms; 0 = never). */
  errorUpdatedAt: number;
  /** A request for this query is in flight. */
  fetching: boolean;
  /** When this visit to the screen started (epoch ms). */
  mountedAt: number;
  /** The data was already on screen during this visit. */
  dataWasShown: boolean;
};

export type QueryScreenOptions = {
  /**
   * A server error on a refresh keeps the copy already on screen (HV pull to
   * refresh did this before). Off = a server error always shows the error.
   */
  keepDataOnServerError?: boolean;
};

export type QueryScreenState =
  | { kind: 'loading' }
  /** `offlineSince` = age for the offline bar, or null for no bar. */
  | { kind: 'data'; offlineSince: number | null }
  | { kind: 'not-available' }
  | { kind: 'error'; error: unknown };

export function queryScreenState(i: QueryScreenInput, opts: QueryScreenOptions = {}): QueryScreenState {
  const hasError = i.error !== null && i.error !== undefined;
  // Has this visit's request answered yet? Data restored from the phone (or
  // left in memory by an earlier visit) is older than the visit.
  const answered = (i.hasData && i.dataUpdatedAt >= i.mountedAt) || (hasError && i.errorUpdatedAt >= i.mountedAt);
  if (!answered) return { kind: 'loading' };

  if (!hasError) {
    if (i.hasData) return { kind: 'data', offlineSince: null };
    return i.fetching ? { kind: 'loading' } : { kind: 'error', error: null };
  }

  if (isOfflineQueryError(i.error)) {
    // The copy this query holds, with its true age. A copy loaded during this
    // visit (then a refresh failed offline) shows its age too.
    if (i.hasData) return { kind: 'data', offlineSince: i.dataUpdatedAt };
    return i.fetching ? { kind: 'loading' } : { kind: 'not-available' };
  }

  // A real server error.
  if (opts.keepDataOnServerError && i.dataWasShown && i.hasData) {
    return { kind: 'data', offlineSince: i.dataUpdatedAt < i.mountedAt ? i.dataUpdatedAt : null };
  }
  return i.fetching ? { kind: 'loading' } : { kind: 'error', error: i.error };
}
