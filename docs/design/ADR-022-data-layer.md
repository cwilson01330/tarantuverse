# ADR-022 — Mobile data layer: hand-built offline layer now, TanStack Query later

**Status:** Proposed — 2026-12-03 (accept after Release checkpoint E). Pilot live in code on one
screen per app; nothing else reads through TanStack Query yet.
**Apps:** Tarantuverse mobile (`apps/mobile`) and Herpetoverse mobile
(`apps/mobile-herpetoverse`). The websites are not affected.
**Spec:** `docs/superpowers/specs/2026-12-01-offline-mode-design.md` (sections 3, 7, 9).

---

## Context

Both mobile apps load data the same way: every screen calls `apiClient` (axios, one per
app in `src/services/api.ts`) in an effect or on focus and keeps the result in local
state. Offline mode needed two things on top of that: a read cache (show what was last
loaded) and an outbox (logs made without a connection, sent later).

Three approaches were considered (spec section 3):

- **A.** A small layer inside the existing request helpers: a read cache in `apiClient`'s
  interceptors and an on-phone outbox. All JS, OTA-safe, and screens keep working as they
  do. Each logging call site is switched over by hand.
- **B.** Move the apps onto TanStack Query (`useQuery`, persisted cache, paused and
  persisted mutations). The standard tool, but it means rewriting how about 50 screens
  load data, including the largest files in both apps.
- **C.** A local database that syncs. Needs a native module (store builds) and two-way
  sync that the in-scope features don't need.

## Decision

**A now, B later.** Offline mode ships on A. A is shaped so B can take over its insides
without screens noticing, and B's foundation is installed now:

- `@tanstack/react-query`, `@tanstack/react-query-persist-client` and
  `@tanstack/query-async-storage-persister` (v5) in both apps. Pure JS; the bundle check
  (`pnpm run check:bundle`) still finds one React Native and one copy of each TanStack
  package.
- One `QueryClient` per app (`src/lib/query/client.ts`), provided at the root by
  `PersistQueryClientProvider` with an AsyncStorage persister under the key
  `rq_cache_v1`.
- A pilot screen per app reads through `useQuery`: the invert care sheet on Tarantuverse
  (`app/invert-species/[id].tsx`) and the species care sheet on Herpetoverse
  (`app/species/[id].tsx`).

### Rule for screens

- **New screens use TanStack Query** (`useQuery` with `apiQueryOptions(path)`, or the
  `useApiQueryScreen` hook when the screen needs the offline bar / "Not available
  offline").
- **Existing screens move when we are working in them anyway**, one at a time, never as a
  sweep. A move is only done when the screen's online requests stay the same (count,
  paths, params) and its offline UX stays the same.

## Key naming

There is one naming for API data, and it lives in each app's
`src/lib/offline/routes.ts` (`keyForRequest(method, url, params, base)`). It maps an
allow-listed GET to a TanStack-style key, for example `['inverts', 'list']`,
`['invert', id]`, `['invert', id, 'feedings']`, `['reptile-species', id]`.

- The A read cache stores responses under these keys.
- `useQuery` keys for API GETs come from the same function: `apiQueryKey(path)` in
  `src/lib/query/api-query.ts` calls `keyForRequest`. Keys for API GETs are never typed
  by hand. A path routes.ts doesn't know (for example an id that isn't UUID-shaped) gets
  `['api', path]`, which is never persisted and never in the A cache.
- Adding a screen to TanStack Query therefore starts with its GETs being in routes.ts. A
  route added there for B is also cached by A; that is intended while both exist.

## Outbox entry = mutation shape

An A outbox entry (`src/lib/offline/outbox.ts`) is:

```
{ id (= client_id), accountId, app, mutationKey, animalId,
  variables: { path, body }, createdAt, attempts, nextTryAt, lastError? }
```

with `mutationKey` such as `['feeding', 'create']`, `['molt', 'create']` (Tarantuverse)
or `['shed', 'create']`, `['weight', 'create']` (Herpetoverse). `mutationKey` +
`variables` is exactly what a TanStack mutation is keyed and called with, and `id` is
the server-side `client_id` that makes a replayed create return the first row.

How it would map onto B later:

- One `queryClient.setMutationDefaults(['feeding', 'create'], { mutationFn })` per kind,
  where `mutationFn(variables)` posts `variables.body` (which already carries `client_id`)
  to `variables.path`. Screens call `useMutation({ mutationKey: ['feeding', 'create'] })`.
- Waiting entries become paused mutations persisted by the same persister
  (`shouldDehydrateMutation` allowing those keys) and resumed with
  `queryClient.resumePausedMutations()` after restore. Default mutation functions are
  required for this, because a persisted mutation has no function of its own.
- What TanStack does not give us and has to be kept on top: entries held per account
  (an entry is only sent while its own account is signed in), the 401 "hold until signed
  in" class, the retry classes (no response / timeout / 408 / 429 / 502-504 retried with
  backoff, other 4xx moved to "couldn't be saved"), oldest-first one-at-a-time sending,
  the Feeding Day split into one entry per animal, and the "couldn't be saved" list with
  Dismiss. These live in A's outbox today and would move into the mutation defaults and
  a small wrapper, not disappear.
- The persisted cache's per-account rule (below) would have to cover mutations too
  before any mutation is persisted.

Until then, no mutation is persisted by TanStack Query (`shouldDehydrateMutation` returns
false): the outbox is the only place a waiting write lives.

## How the A cache and the persister coexist

| | A read cache | TanStack Query persister |
| --- | --- | --- |
| Where | `offline_cache_v1:{app}:{account}:*` (one entry per key, LRU, 300 entries / 2 MB per account) | one key `rq_cache_v1` |
| What | every allow-listed GET in routes.ts, for every screen | only queries `isPersistedQueryKey` allows: the pilot care sheet (`['invert-species', id]` TV, `['reptile-species', id]` HV), with data, at most 50, none older than 7 days |
| Written by | the `apiClient` response interceptor on any real 2xx | the persister, throttled to once a second, when the query cache changes |
| Read by | the `apiClient` error interceptor, when a GET fails offline | `PersistQueryClientProvider` once at app start (restore), then the in-memory `QueryClient` |

Which one serves what:

- **Screens not on TanStack Query** (all but the pilots) are served by A only, exactly as
  before. The QueryClient is idle for them.
- **The pilot screens** call `apiClient`, so A still runs underneath: token, 401
  sign-out, Simulate offline, the single retry of a dropped GET, and the cache fallback.
  The query function (`apiQueryOptions`) then decides:
  - a real answer → it becomes the query's data;
  - an answer from the A cache (the phone is offline) → that copy is put into the query
    with **its own load time** (only if the query doesn't already hold a newer copy) and
    the fetch fails as offline. The screen shows the query's copy with the offline bar and
    the copy's true age.
  - no copy anywhere → "Not available offline".
- Online, a pilot screen shows a loading state until its own request answers, even when a
  persisted copy exists, as before. Showing the persisted copy first is a possible later
  change, decided per screen, not part of this step.
- The same care sheet can be stored twice (A and the persister). That costs storage, not
  correctness; the newer copy wins on screen.

Both are per account and both are cleared together:

- The persisted blob's `buster` is the account id it was written for. The persister
  (`createAccountPersister` in `src/lib/query/persist.ts`) stamps every save with the
  account signed in at that moment, skips the write if the account changed before it
  lands, and on restore deletes the blob and restores nothing under any other account
  or when signed out. `PersistQueryClientProvider` restores once at mount and can't
  follow a `buster` prop that changes later, which is why the check is inside the
  persister.
- Before any non-public query is persisted, persistence must be per account AND per
  session. Per session = a clear generation: `clearQueryCache` bumps it, a save is
  stamped `account@generation`, and the write is refused unless both still match, so a
  save queued before a sign-out can't land after the same account signs back in
  (restore compares the account part only). Both conditions are now in place.
  A clear issued after a write has started still wins (AsyncStorage runs operations in call order).
- Sign-out, account deletion and a forced sign-out on 401 all call `clearOfflineCache`
  (`src/services/api.ts`); it clears the A cache for that account and then calls the
  listeners registered with `onOfflineCacheCleared`. `src/lib/query/client.ts` registers
  `clearQueryCache`, which empties the in-memory QueryClient and removes `rq_cache_v1`.
- Errors are never persisted (an axios error carries the request config, including the
  `Authorization` header). A query whose last fetch failed offline is stored as the
  success it last was, with its own `dataUpdatedAt`.

### Defaults

- `retry: false` — A already retries a dropped GET once; a second retry layer would add
  requests.
- `refetchOnWindowFocus: false`, `refetchOnReconnect: false` — no new requests that
  screens didn't make before.
- `networkMode: 'always'` — offline decisions stay with A's detection (no response,
  timeout, 502/503/504, Simulate offline; never 401). TanStack's own online detection is
  not used.
- `gcTime` 7 days on the client, persister `maxAge` 7 days, and each persisted query is
  dropped once its copy is older than 7 days. Why 7 days and not the 24 hours first
  suggested in the plan: the offline bar always shows the copy's age, so an older copy is
  shown honestly rather than hidden, and a keeper who checks a care sheet at an expo or a
  reptile room a few days after last opening it is the case this exists for. Care sheets
  change rarely. Past a week, A's copy (if it still has one) is used, with its own age.
  `gcTime` has to be at least the max age or restored queries are dropped from memory
  (and from the next save) after the default 5 minutes. When screens with
  fast-changing data move over, they should get their own, shorter limits.

## Before A can be deleted

A stays until all of these are true:

1. Every screen in the offline scope (Home/Dashboard, Collection, Feeding Day, animal
   detail and its log lists, care sheets — both apps) reads through `useQuery`, with the
   same requests online, and its persisted keys are allowed by the persister's predicate.
2. The persister's limits are reworked for that load: one AsyncStorage key holding every
   screen's data would outgrow a single value (Android's AsyncStorage handles large single
   values poorly). Likely a per-query persister (`experimental_createQueryPersister`) or a
   split storage layout, with least-recently-used eviction like A's.
3. The outbox is replaced by persisted mutations as described above, with the per-account
   hold, the retry classes, oldest-first sending and "couldn't be saved" carried over, and
   tested against the same cases as A's (`flush after timeout sends same client_id`,
   `401 holds entries`, `entries held for other account`, `one rejected entry does not
   stop the queue`, `queued bulk splits per animal`).
4. The "Waiting to send" rows and the "fed today" badge hiding read from the mutation
   cache instead of `usePendingLogs`.
5. Waiting entries already on keepers' phones are migrated (or sent) before the outbox
   code goes: an update must never drop an entry.
6. The offline bar and "Not available offline" are driven from query state on every
   screen, and the `fromCache` tagging in `apiClient` (and `useScreenOffline`) has no
   readers left.

Only then can the A cache interceptors, the outbox and their storage keys be removed, in
a release of their own.

## Consequences

- Two caching mechanisms run side by side for as long as the move takes. The table
  above is the reference for which one answers what; both are cleared together.
- The pilot adds three dependencies to each app's bundle. They are pure JS, OTA-safe, and
  already checked for duplicate copies.
- Moving a screen is now a small, testable step: put its GETs in routes.ts (if not there),
  call `apiQueryOptions` / `useApiQueryScreen`, allow its key in `isPersistedQueryKey` if
  it should survive a restart, and show that its online requests are unchanged.
- The shared query libs (`persist.ts`, `screen-state.ts`, `api-query.ts`,
  `useApiQueryScreen.ts`) are identical in both apps below their marker line; only
  `client.ts` differs (which keys are persisted). They are pinned by
  `apps/api/tests/test_query_libs_in_sync.py` (identical below the marker, expected symbols).

Tests: `src/lib/query/__tests__/care-sheet-query.test.ts` in both apps
(`care sheet renders from persisted query offline`, online with no bar, no leak across
accounts, sign-out / 401 clearing, what is persisted).
