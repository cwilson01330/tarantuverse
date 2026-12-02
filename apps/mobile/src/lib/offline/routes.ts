// Offline read-cache route table, Tarantuverse mobile (apps/mobile).
//
// keyForRequest(method, url, params, base) maps an allow-listed GET to a TanStack-style
// query key (null = not cached). The allow-list below is per app and NOT
// pinned by the sync test; the matching engine is shared (route-engine.ts).
//
// Allow-list = every GET issued by these screens (reads through helpers in
// src/lib/*.ts and src/services/* included):
//   Home          app/(tabs)/index.tsx
//   Collection    app/(tabs)/collection.tsx
//   Feeding Day   app/(tabs)/feeding.tsx
//   Animal detail app/invert/[id].tsx
//   Care sheets   app/species/[id].tsx, app/invert-species/[id].tsx
//
// Params dropped on purpose: `tz_offset_minutes` (it only shifts which calendar
// day the server calls "today"; the offline bar already says how old the copy
// is, and keying on it would make a trip across a time zone miss the cache).
// Any param NOT listed for a rule returns null, so a request the table does
// not know about is never cached under a key that could return the wrong copy.
//
// Deliberately NOT cached (chrome, not the screen's data): /notifications/*,
// /messages/direct/unread-count, /announcements/active, /whats-new/ (own
// session cache), /auth/me/premium-intro, /system/status (features_v1 is
// already saved on the phone), /species-shortlist/*, /theme-preferences/, and
// /expenses/animal-cost (money stays off the read cache; the card hides itself).
import type { QueryKey } from './cache';
import { compileRules, matchRequest, truthy, withCollection, type Rule } from './route-engine';

const RULES = compileRules([
  // Home + Collection: the whole cross-taxon list (`collection` = owner id when
  // reading a collection shared with you), plus Collection's Died filter
  // (`status=deceased`). `taxon=` and other statuses are other screens.
  {
    path: '/inverts',
    keep: ['collection', 'status'],
    key: (_i, p) => {
      if (p.status === 'deceased') return withCollection(['inverts', 'list', 'deceased'], p);
      if (p.status) return null;
      return withCollection(['inverts', 'list'], p);
    },
  },
  // Home, Collection, Feeding Day.
  { path: '/inverts/feeding-status', drop: ['tz_offset_minutes'], key: () => ['inverts', 'feeding-status'] },
  // Collection, Feeding Day (location picker / grouping).
  { path: '/inverts/locations', keep: ['collection'], key: (_i, p) => withCollection(['inverts', 'locations'], p) },
  // Home + Collection: premolt alerts.
  { path: '/premolt/dashboard', key: () => ['premolt', 'dashboard'] },
  // Home: Insights card + "who needs me".
  { path: '/analytics/collection', drop: ['tz_offset_minutes'], key: () => ['analytics', 'collection'] },
  // Home: enclosure count.
  { path: '/enclosures', drop: ['tz_offset_minutes'], key: () => ['enclosures', 'list'] },
  // Home: feeder stock strip.
  { path: '/feeder-colonies', key: () => ['feeder-colonies', 'list'] },
  // Home + Collection: colonies (default), archived/ended (past), include_inactive.
  {
    path: '/colonies',
    keep: ['include_inactive', 'status', 'collection'],
    key: (_i, p) => {
      const base: (string | number)[] = ['colonies', 'list'];
      if (p.status === 'past') base.push('past');
      else if (p.status) base.push('status', p.status);
      else if (truthy(p.include_inactive)) base.push('with-archived');
      return withCollection(base, p);
    },
  },
  // Collection: free-plan cap notice.
  { path: '/promo-codes/me/limits', key: () => ['plan', 'limits'] },
  // Animal detail: what the viewer may do (co-keeper role).
  { path: '/collection-members/shared-with-me', key: () => ['collection-members', 'shared-with-me'] },
  // Animal detail + Collection quick-Fed refresh: the animal and its logs.
  { path: '/inverts/:id', key: ([id]) => ['invert', id] },
  ...['feedings', 'molts', 'substrate-changes', 'photos', 'growth', 'pairings', 'events', 'care-logs', 'egg-sacs', 'post-molt-pause'].map(
    (sub): Rule => ({ path: `/inverts/:id/${sub}`, key: ([id]) => ['invert', id, sub] }),
  ),
  { path: '/inverts/:id/feeding-stats', drop: ['tz_offset_minutes'], key: ([id]) => ['invert', id, 'feeding-stats'] },
  // Animal detail: premolt card.
  { path: '/premolt/inverts/:id', key: ([id]) => ['invert', id, 'premolt'] },
  // Animal detail (species hint) + invert-species care sheet.
  { path: '/invert-species/:id', key: ([id]) => ['invert-species', id] },
  // Care sheets: keeper signals block.
  { path: '/invert-species/:id/keeper-signals', key: ([id]) => ['invert-species', id, 'keeper-signals'] },
  // app/species/[id].tsx (tarantula care sheet).
  { path: '/species/:id', key: ([id]) => ['species', id] },
]);

/**
 * Query key for an API GET, or null when it is not cached. `base` = the API
 * base URL (apiClient's baseURL); an absolute URL outside it returns null.
 */
export function keyForRequest(method: string, url: string, params?: object, base?: string): QueryKey | null {
  return matchRequest(RULES, method, url, params, base);
}
