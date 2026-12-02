// Offline read-cache route table, Herpetoverse mobile (apps/mobile-herpetoverse).
//
// keyForRequest(method, url, params, base) maps an allow-listed GET to a TanStack-style
// query key (null = not cached). The allow-list below is per app and NOT
// pinned by the sync test; the matching engine is shared (route-engine.ts).
//
// Allow-list = every GET issued by these screens (reads through helpers in
// src/lib/*.ts and src/services/* included):
//   Dashboard     app/(tabs)/dashboard.tsx
//   Collection    app/(tabs)/index.tsx
//   Feeding Day   app/feeding-day.tsx
//   Animal detail src/screens/AnimalDetailScreen.tsx (+ FeedingCard it renders)
//   Care sheet    app/species/[id].tsx
//
// Params dropped on purpose: `tz_offset_minutes` (it only shifts which calendar
// day the server calls "today"; the offline bar already says how old the copy
// is). Any param NOT listed for a rule returns null, so a request the table does
// not know about is never cached under a key that could return the wrong copy.
//
// Deliberately NOT cached (chrome, not the screen's data): /notifications/*,
// /whats-new/ (own session cache), /expenses/animal-cost (money stays off the
// read cache; the card hides itself).
import type { QueryKey } from './cache';
import { compileRules, matchRequest, truthy, withCollection, type Rule } from './route-engine';

const RULES = compileRules([
  // Dashboard + Collection: every animal in one call. Only the plain list and
  // the Died archive are cached; `taxon=` and other statuses are other screens.
  {
    path: '/animals',
    keep: ['collection', 'status'],
    key: (_i, p) => {
      if (p.status === 'deceased') return withCollection(['animals', 'list', 'deceased'], p);
      if (p.status) return null;
      return withCollection(['animals', 'list'], p);
    },
  },
  // Dashboard + Feeding Day.
  { path: '/animals/feeding-status', drop: ['tz_offset_minutes'], key: () => ['animals', 'feeding-status'] },
  // Dashboard + Collection: free-plan cap counter.
  { path: '/animals/limits', key: () => ['animals', 'limits'] },
  // Collection + Feeding Day: location picker / grouping.
  { path: '/animals/locations', keep: ['collection'], key: (_i, p) => withCollection(['animals', 'locations'], p) },
  // Dashboard: feeder stock strip.
  {
    path: '/hv-feeder-stocks',
    keep: ['include_inactive'],
    key: (_i, p) => (truthy(p.include_inactive) ? ['hv-feeder-stocks', 'list', 'with-inactive'] : ['hv-feeder-stocks', 'list']),
  },
  // Animal detail: what the viewer may do (co-keeper role).
  { path: '/collection-members/shared-with-me', key: () => ['collection-members', 'shared-with-me'] },
  // Animal detail: the animal and its logs.
  { path: '/animals/:id', key: ([id]) => ['animal', id] },
  ...['weight-logs', 'feedings', 'sheds', 'photos', 'events', 'prey-suggestion'].map(
    (sub): Rule => ({ path: `/animals/:id/${sub}`, key: ([id]) => ['animal', id, sub] }),
  ),
  { path: '/animals/:id/weight-logs/trend', key: ([id]) => ['animal', id, 'weight-logs', 'trend'] },
  // Animal detail: FeedingCard's per-animal status.
  { path: '/animals/:id/feeding-status', drop: ['tz_offset_minutes'], key: ([id]) => ['animal', id, 'feeding-status'] },
  // Care sheet.
  { path: '/reptile-species/:id', key: ([id]) => ['reptile-species', id] },
]);

/**
 * Query key for an API GET, or null when it is not cached. `base` = the API
 * base URL (apiClient's baseURL); an absolute URL outside it returns null.
 */
export function keyForRequest(method: string, url: string, params?: object, base?: string): QueryKey | null {
  return matchRequest(RULES, method, url, params, base);
}
