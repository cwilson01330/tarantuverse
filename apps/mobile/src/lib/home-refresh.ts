/**
 * Home's refresh rules for the offline bar (TV mobile, app/(tabs)/index.tsx).
 *
 * Home is a tab: it stays mounted for the whole session, so its full load
 * (`fetchDashboardData`) runs once on mount and again only on pull-to-refresh.
 * Coming back to the tab ran a LIGHT refresh (stats + feeding status) that can
 * only add marks, so a bar lit once by one dropped request stayed lit all
 * session over live data ("the app says I'm offline although everything else
 * is working", outputs/sdd/offline/false-offline-investigation.md).
 *
 * The rule now (spec 2026-12-01 section 7, "any 2xx clears the offline
 * state"): while the bar is showing, a return to Home reloads EVERYTHING, the
 * way pull-to-refresh does, so the bar clears once every piece on screen has
 * been answered online again, and stays (with the oldest age) while any piece
 * still comes from the phone's copy or is old data kept on screen.
 */
import { isOfflineError } from './offline/detect';
import { markCached, type ScreenOffline } from './offline/state';

/** A return to Home within this long of the last load reloads nothing (request budget). */
export const HOME_FOCUS_REFRESH_GAP_MS = 60_000;

/**
 * none  - nothing (never loaded yet: the mount load is still running; or the
 *         last load was under a minute ago)
 * light - the two "who needs me" reads (Insights stats + feeding status)
 * full  - every Home read, like pull-to-refresh: the bar is showing
 */
export type HomeRefreshKind = 'none' | 'light' | 'full';

/**
 * What a return to Home (tab focus, or the outbox having sent entries) reloads.
 * Pass `lastLoadedAt` + `now` to apply the one-minute gap (tab focus); leave
 * them out to skip it (the outbox refetch).
 */
export function homeRefreshKind(opts: {
  offlineSince: number | null;
  lastLoadedAt?: number | null;
  now?: number;
}): HomeRefreshKind {
  if (opts.lastLoadedAt !== undefined) {
    if (!opts.lastLoadedAt) return 'none';
    const now = opts.now ?? Date.now();
    if (now - opts.lastLoadedAt < HOME_FOCUS_REFRESH_GAP_MS) return 'none';
  }
  return opts.offlineSince !== null ? 'full' : 'light';
}

/**
 * "Old data stays on screen" (`offline.reset({ keptOld: true })`) only when the
 * read failed offline AND that piece really is on screen from an earlier load.
 * A piece that never loaded shows its empty state ('-'), not old data.
 */
export function keptOldFor(err: unknown, shownBefore: boolean): boolean {
  return shownBefore && isOfflineError(err);
}

/**
 * Full-load generations. Each full load starts a new one; an answer that
 * arrives after a newer full load began is dropped (that load reads the same
 * thing again), so a late cached answer can't re-light a bar the newer load
 * cleared.
 */
export function createLoadGenerations() {
  let current = 0;
  return {
    /** A full load starts: returns its generation. */
    start: (): number => ++current,
    /** The generation a light refresh belongs to. */
    current: (): number => current,
    isCurrent: (gen: number): boolean => gen === current,
  };
}

/**
 * Mark answers on the bar only if the full load they belong to is still the
 * newest one. A late answer from an older load (a read the full load doesn't
 * await: feeding status, premolt) that came from the phone's copy must not
 * re-light a bar a newer load already cleared. Returns whether it marked.
 */
export function markIfCurrent(
  loads: { isCurrent: (gen: number) => boolean },
  gen: number,
  offline: ScreenOffline,
  ...results: unknown[]
): boolean {
  if (!loads.isCurrent(gen)) return false;
  markCached(offline, ...results);
  return true;
}

/**
 * What logging a first feeding from Home's card refreshes: a lit bar means a
 * full reload (so an online answer clears it, like a return to the tab); with
 * no bar it stays the one light feeding-status read.
 */
export function onLoggedRefreshKind(offlineSince: number | null): 'full' | 'status' {
  return offlineSince !== null ? 'full' : 'status';
}
