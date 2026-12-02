// Offline mode (Tarantuverse mobile): copy.ts. Two copies exist: apps/mobile and
// apps/mobile-herpetoverse, identical below the marker line; pinned by
// apps/api/tests/test_offline_libs_in_sync.py.
// ---- shared below: keep identical in both copies ----
/**
 * Offline copy that is a pure function of its input. Exact wording is fixed by
 * the spec (section 4); theme colours are applied by the components.
 */

export const NOT_AVAILABLE_OFFLINE = 'Not available offline';

/**
 * Age of a cached copy: `just now` (under a minute), `{n} min ago`,
 * `{n} h ago`, `{n} days ago` (`1 day ago` singular). Whole units, rounded
 * down, so the text is never fresher than the data. A negative or non-finite
 * age (clock moved) reads as `just now`.
 */
export function formatCacheAge(ms: number): string {
  const safe = Number.isFinite(ms) && ms > 0 ? ms : 0;
  const minutes = Math.floor(safe / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? '1 day ago' : `${days} days ago`;
}

/** The thin bar under the header: "Offline · showing what you last loaded 2 h ago". */
export function offlineBarText(ageMs: number): string {
  return `Offline · showing what you last loaded ${formatCacheAge(ageMs)}`;
}
