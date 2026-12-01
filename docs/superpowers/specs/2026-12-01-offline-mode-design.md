# Offline mode, shapes 1 + 2 (both mobile apps) — design

Date: 2026-12-01 · Status: approaches agreed with Cory (option "A, built toward B"); awaiting Cory's review
Products: Tarantuverse mobile (`apps/mobile`), Herpetoverse mobile (`apps/mobile-herpetoverse`), API (`apps/api`). Both websites stay online-only.

## 1. Why

- **Outage, 2026-11-30 21:39 → 2026-12-01 00:14 UTC.** Render suspended the API for billing; every request returned 503 for ~2.5 hours. Both apps showed errors and empty screens, and nothing could be logged.
- **Everyday bad signal.** Keepers log standing at the rack, often in a garage, basement or reptile room with poor signal. This happens far more often than an outage and is the bigger reason.
- Cory's direction: offline that covers *reading what you last saw* (shape 1) and *logging simple things, sent later* (shape 2), built now in a way that walks toward a proper data library (TanStack Query, "B") rather than away from it. He asked that the risky parts go slowly, in small releases, with frequent testing on a real phone.

## 2. Goals, non-goals, anti-goals

Goals
1. With no connection (or the server down), the main screens show their last-loaded copy with an honest "offline · last loaded N ago" bar, instead of errors or endless spinners.
2. Fed / refused feedings, Tarantuverse molts, and Herpetoverse sheds and weights can be logged offline. They are saved on the phone, shown immediately as "Waiting to send", and sent automatically when the connection returns.
3. No duplicate logs, ever — however many times an entry is retried, from however many phones.
4. Work toward B: every piece built here is shaped like its TanStack Query counterpart, TanStack Query is installed and running on one pilot screen per app, and all *new* screens use it from now on.
5. Ships as over-the-air updates only (JS only; no new native module, no store build).

Non-goals
- Photos, new animals, edits, deletes, substrate changes, care logs, events, colonies, breeding, expenses offline (shape 3).
- Offline on the websites.
- Rewriting the existing big screens onto TanStack Query now (they move later, one at a time, when we're in them anyway).
- Offline reminder buttons (Fed / Refused / Tomorrow on a notification). They keep working as today; if the post fails they behave as today. (Builder may route them through the outbox only if trivial; not required.)

Anti-goals (a failure even if it "works")
- A log created twice.
- A log sent under the wrong account, or silently lost.
- A keeper signed out just because they were offline.
- Cached data presented as if it were live.
- Anything that needs a store build.
- Any change in behaviour for keepers who are online (same screens, same requests, same results).

## 3. Approaches considered

- **A. A small layer on the existing request helpers.** Cache GET responses in the shared `apiClient` (`src/services/api.ts`, one per app); an on-phone "outbox" for the four log kinds; an optional phone-made ID on the server so retries can't duplicate. Fits how both apps work today (every screen fetches its own data through `apiClient` on focus), all JS, OTA-safe. Each logging call site is switched over by hand.
- **B. Move both apps onto TanStack Query** (with its async-storage persister) and use its caching and paused/persisted mutations. The standard tool, makes every future screen offline-friendly — but means rewriting how ~50 screens load data, including the largest files in both apps. Much bigger and riskier for the same visible result today.
- **C. A local database that syncs** (expo-sqlite / WatermelonDB). Needs a native module (store builds) and brings two-way sync problems shape 3 would need and shapes 1+2 don't.

**Chosen: A, built so it hands over to B** (Cory: "A but work toward B"; option 1 of the follow-up):
- A's cache and outbox, transparent to screens, but shaped like B's pieces (query-style keys, mutation-style entries) so B can later replace their insides without screens noticing.
- TanStack Query installed now, wired to the same on-phone storage, with one small pilot screen per app (the care-sheet viewer); every new screen uses it from now on.
- The server-side phone-made IDs are needed by both A and B, so that work is permanent.
- Rejected "B now for the in-scope screens": no throwaway code, but those are the biggest, busiest screens in both apps — too much risk before keepers see anything.

## 4. What the keeper experiences (agreed)

**Offline (no connection, or the server answering 502/503/504):**
- A thin bar under the header: **"Offline · showing what you last loaded 2 h ago"** (relative time of the oldest copy on screen, or of the screen's own copy — builder's call, must be honest).
- Home/Dashboard, Collection, Feeding Day, any animal detail page already opened on this phone, and any care sheet already viewed show their last copy.
- Anything never loaded on this phone shows **"Not available offline"** (never an endless spinner).

**Logging while offline:**
- Fed / Refused / molt / shed / weight saves instantly with a short message **"Saved on this phone · sends when you're back online"**.
- The animal shows the new entry immediately, marked **"Waiting to send"**. Feeding Day / Collection / Home treat a waiting *accepted* feeding as fed today (not due, not overdue); a waiting refusal just shows as "Refused · waiting to send".

**When the connection returns:**
- Waiting entries send automatically, oldest first: on app open, on return to foreground, and after any request succeeds.
- Each carries its own ID, so a retry can never duplicate.
- If the server refuses one (e.g. the animal was marked died on another phone → 409, or it no longer exists → 404), the keeper sees **"1 entry couldn't be saved"** with the reason and a way to dismiss it. Nothing is dropped silently.
- After sending, screens refetch, so due dates, premolt alerts and reminders are recalculated by the server.

**Safety rules (agreed):**
- Waiting entries belong to the account that made them. If another account signs in on the phone, they are held — never sent under the wrong account — until the original account signs back in.
- If the sign-in expired while offline, entries wait until the keeper signs in again (a 401 never discards an entry and never counts as "offline").
- Co-keepers: same rules; the server checks their role when the entry arrives (a 403 lands in "couldn't be saved").

## 5. Scope: which requests

**Read cache (shape 1)** — GET responses used by: Home/Dashboard, Collection, Feeding Day, animal detail (including the log lists it loads: feedings, molts/sheds, weights, photos list metadata — not image files), and the species care-sheet screens. Both apps. The builder maps the exact routes from the screens (an allow-list, not "every GET"). Images keep using the existing image cache; photos that were never downloaded simply don't show.

**Outbox (shape 2)** — create requests only:
- Tarantuverse: feedings (single — all mobile call sites, e.g. `(tabs)/collection.tsx` quick Fed, `(tabs)/index.tsx`, `FirstFeedingCard`, animal detail / add-feeding screens, the shared-collection screen) and Feeding Day's `POST /inverts/bulk-feedings`; molts (`tarantula/add-molt.tsx` and the invert add-molt screen).
- Herpetoverse: feedings (`/animals/{id}/feedings`, `/animals/{id}/quick-feed`, Feeding Day `POST /animals/bulk-feedings`), sheds (`/animals/{id}/sheds`), weights (`/animals/{id}/weight-logs`).
- Out: animal creation and the first-feeding seed on the add form (the animal itself needs the server), photos, edits/deletes of existing logs.

## 6. Server (API) — the permanent part

- Optional `client_id` (UUID) on the create bodies of the routes above (TV feeding + molt create routes the mobile app uses, incl. the legacy `/tarantulas/{id}/…` facades it still calls; HV feeding, quick-feed, shed and weight-log create). Bulk feeding requests take an optional `client_ids: {animal_or_invert_id: uuid}`.
- New nullable `client_id` UUID column on `feeding_logs`, `molt_logs`, and the HV shed- and weight-log tables, each with a unique partial index `WHERE client_id IS NOT NULL` (migration, additive).
- A create with a `client_id` that already exists **for the same owner** returns the existing row (same response shape, 200) — never a second row. The same `client_id` belonging to someone else → 409. Under concurrency the unique index decides (same savepoint + IntegrityError pattern as the reminder-action routes).
- Old app versions (no `client_id`) behave exactly as today.
- The existing reminder idempotency (`reminder_date` unique index) is unchanged.

## 7. Phones — the A pieces, shaped for B

**Offline detection:** a request counts as "offline" when it fails with no response (network error / timeout) or gets 502, 503 or 504. A 401 is never "offline" (existing sign-in handling applies). Any 2xx clears the offline state. No connection-detection library (keeps it OTA-safe).

**Read cache:**
- Lives in / next to each app's `apiClient` (response interceptor stores successful allow-listed GETs; on an offline failure the request resolves from the cache with a flag the bar reads).
- Keyed by **query-style keys** (e.g. `['inverts', 'list']`, `['invert', id]`, `['invert', id, 'feedings']`) via one route→key table, so B's `useQuery` keys can later read the same names.
- Stored per account and per app; cleared on sign-out and account deletion; size-capped with least-recently-used eviction (cap is the builder's call).
- Storage format compatible with — or easily migrated into — TanStack Query's async-storage persister.

**Outbox:**
- One module per app (`src/lib/outbox.ts` or similar), entries shaped like TanStack mutations: `{ id (= client_id), accountId, app, mutationKey (e.g. ['feeding','create']), variables (path + body), createdAt, attempts, lastError }`, persisted in AsyncStorage.
- Every in-scope call site calls one helper (e.g. `queueLog(kind, animalId, body)`) instead of posting directly. Online, it sends right away (same request as today plus `client_id`); offline, it queues.
- Sending: oldest first, one at a time; triggers on app open, foreground, and after any successful request. 2xx → removed. 4xx other than 401 → moved to "couldn't be saved" with the server's message. 401 → held until signed in. Offline/5xx → kept, retried later with backoff.
- Account switch: only entries whose `accountId` matches the signed-in account are sent.
- A small `usePendingLogs(animalId?)` hook lets screens merge waiting entries into what they show (the "Waiting to send" rows, and "fed today" on Feeding Day / Collection / Home).

**TanStack Query (toward B):**
- Install `@tanstack/react-query` (v5) + its async-storage persister in both apps (pure JS; must pass `pnpm run check:bundle`).
- One `QueryClient` per app, persisted to AsyncStorage, provided at the root.
- Pilot: move the care-sheet viewer screen to `useQuery` in each app.
- Write a short ADR (`docs/design/ADR-0xx-data-layer.md`) recording: the A-now / B-later decision, the key naming, the outbox entry shape, and the rule "new screens use TanStack Query; existing screens move when we're in them".

## 8. Rollout — slow, small, tested on a phone each time (Cory)

Each step is its own release; Cory tests on a real phone (airplane mode, and a fake "server down") before the next:
1. **Server `client_id` + migration.** Harmless to old apps. Deploy alone.
2. **Read cache + offline bar**, Tarantuverse mobile first, then Herpetoverse.
3. **Outbox for feedings** (incl. Feeding Day bulk), both apps.
4. **Outbox for molts, sheds, weights.**
5. **TanStack Query install + pilot screens + ADR.** (May move earlier or later; it touches no offline path.)

Testing: jest for the cache, offline detection and outbox logic (pure, injected storage/clock); API tests for `client_id` dedup (same owner returns the first row, other owner 409, concurrency, bulk); a written airplane-mode checklist per step.

A What's new entry (both apps) once steps 2–4 are live for keepers, dated the following Monday per the weekly routine.

## 9. Builder check — answers (calls marked "Claude's call" were made by Claude; Cory to check)

1. **Feeding Day bulk offline** (Claude's call): online, Feeding Day posts the bulk request exactly as today (plus `client_ids`). When it has to queue, it queues **one outbox entry per animal**, each sent through the single-feeding create route with its own `client_id`. A refused animal (died, transferred, gone) then fails alone and shows in "couldn't be saved"; the others go through. The bulk route still accepts `client_ids` so an online retry of the whole batch can't duplicate either.
2. **Dedup identity** (Claude's call): `client_id` is globally unique (the index is on `client_id` alone). A repeat whose existing row is for the **same animal** and whose caller has logger access to that animal (the owner or a co-keeper — the collection, not the individual, is what matters) gets the existing row back. A repeat that points at a different animal, or comes from someone without access, → 409. A different body under the same id is ignored: the first write wins (it's a retry by definition).
3. **"Fed today" while waiting** (Claude's call): phones only hide the due/overdue badge for an animal with a waiting accepted feeding and show "Fed · waiting to send". No phone-side re-implementation of due dates, intervals, premolt or counts ("never copy the rule"); everything is recalculated by the server after sending. Home counts may lag until the refetch, which is acceptable.
4. **Offline state on screen** (Claude's call): per screen, not global. A screen shows the bar when **any** of its data on display came from the cache; one request succeeding elsewhere doesn't clear it. The age shown is the oldest cached piece on that screen.
5. **Timeouts** (Claude's call): create requests that go through the outbox use a short timeout (8 s); a timeout counts as offline and the entry is queued. Safe only because the server's `client_id` dedup ships first (rollout step 1 comes before any queued sending). GETs keep today's timeout but fall back to the cache on failure.
6. **Which failures are retried** (Claude's call): retry on no response / timeout, 408, 429, 502, 503, 504 (with backoff). Hold on 401 until signed in. Every other 4xx/5xx → "couldn't be saved" with the server's message.
7. **Account identity** (Claude's call): `accountId` = the signed-in user's id from the user object both AuthContexts already keep in AsyncStorage (it survives an expired token). On sign-out, waiting entries are kept and held for that account. On account deletion (`DELETE /auth/me` from the phone) the phone first sends what it can, then clears that account's outbox and cache.
8. **Shared collections** (Claude's call): co-keepers logging on someone else's collection from the app (`app/shared/[ownerId].tsx`) are in scope — same routes, the server checks the role. Sitter passes are web-only and out of scope.
9. **Testing aid** (Claude's call): an admin-only "Simulate offline" switch (shown only to `is_admin`/`is_superuser` accounts, in the existing admin/settings area of each app) makes the request helper behave as if every request failed, so Cory can test without airplane mode. It never ships visible to keepers.
10. **Opening the app offline** (answered by the code): both AuthContexts already keep the cached session when `/auth/me` fails for any reason other than 401 (TV caps the wait with `AUTH_CHECK_MAX_WAIT_MS`; HV never waits). This must stay true — add a jest test that a network failure on `/auth/me` does not sign out.

## 10. Left to the builder

- Exact route→key table and the allow-list; cache size cap; backoff timing.
- Component structure for the offline bar, the "Waiting to send" rows and the "couldn't be saved" notice (theme colours only; HV dark-first).
- Whether the bar shows the screen's own copy age or the oldest on screen (must be honest).
- Whether reminder buttons also go through the outbox (only if trivial).
- Test names; migration name.
