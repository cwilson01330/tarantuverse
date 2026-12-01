# Offline mode (shapes 1 + 2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Both mobile apps show their last-loaded data when offline and queue feedings, molts, sheds and weights to send later, without duplicates, shipped over the air in small tested steps.

**Architecture:** A cache layer and an on-phone outbox sit on each app's existing `apiClient` (approach A), shaped like TanStack Query keys/mutations so they can later be swapped for it (B). The API gains an optional phone-made `client_id` on log creates, backed by a unique partial index, so a retry returns the first row. TanStack Query is installed and piloted on one care-sheet screen per app.

**Tech Stack:** FastAPI + SQLAlchemy 2 + Alembic (API); Expo / React Native + axios + AsyncStorage + jest (mobile); `@tanstack/react-query` v5 + `@tanstack/query-async-storage-persister` + `@tanstack/react-query-persist-client` (pure JS).

**Spec:** `docs/superpowers/specs/2026-12-01-offline-mode-design.md` (§4 behaviour and §9 calls are binding).

## Global Constraints

- Both mobile apps only (`apps/mobile`, `apps/mobile-herpetoverse`); websites unchanged.
- OTA-only: no new native module; every mobile task ends with `pnpm run check:bundle` passing in the touched app.
- Online behaviour unchanged: same requests (plus `client_id` on creates) and same results for a keeper with a connection.
- "Offline" = no response / timeout / HTTP 502, 503, 504, or the admin "Simulate offline" switch. 401 is never offline.
- Outbox create requests time out after 8000 ms; GETs keep today's 30 s timeout.
- Retry classes: no response, timeout, 408, 429, 502, 503, 504 → keep and retry with backoff; 401 → hold until signed in; any other status → "couldn't be saved".
- Exact copy (theme colours only; HV dark-first; no emoji):
  - bar: `Offline · showing what you last loaded {age}` where age = `just now` (<1 min), `{n} min ago`, `{n} h ago`, `{n} days ago` (`1 day ago` singular)
  - `Not available offline`
  - toast: `Saved on this phone · sends when you're back online`
  - row tag: `Waiting to send`; feeding rows `Fed · waiting to send` / `Refused · waiting to send`
  - notice: `1 entry couldn't be saved` / `{n} entries couldn't be saved`, each with the server's message and a Dismiss button
- Outbox/cache are per account (the user id from the AuthContext user object in AsyncStorage) and per app; cache cleared on sign-out and account deletion; outbox held on sign-out, cleared on account deletion after one send attempt.
- Shared pure libs exist as two copies (TV `apps/mobile/src/lib/offline/*`, HV `apps/mobile-herpetoverse/src/lib/offline/*`) identical below the marker `// ---- shared below: keep identical in both copies ----`, pinned by an API-side sync test like `tests/test_premolt_view_in_sync.py`.
- Never re-implement due/overdue rules on the phone; a waiting accepted feeding only hides that animal's due/overdue badge.
- Repo rules: no git writes by agents; API tests via `with-pg.sh`; JS checks in the mirror after `js-sync.sh`; design-token gate passes; never install into the repo outside the task that adds TanStack Query (and that only via `package.json` + lockfile changes Cory installs).

## Review Focus

1. A keeper with a connection must see exactly today's behaviour — Task 4/5 `online GET never reads the cache` and `online create posts immediately`.
2. A create that reached the server but timed out on the phone, then is retried, must leave one row — Task 1 `test_client_id_replay_returns_first_row` + Task 6 `flush after timeout sends same client_id`.
3. Another account signing in on the phone must never send or see the first account's entries/cache — Task 3 `cache is per account`, Task 6 `entries held for other account`.
4. An expired session while flushing must neither drop entries nor sign the keeper out because of being offline — Task 6 `401 holds entries`, Task 4/5 `network failure on /auth/me keeps the session`.
5. Feeding Day queued offline: one dead animal must not block the rest — Task 7/8 `queued bulk splits per animal` + Task 6 `one rejected entry does not stop the queue`.

---

### Task 1: API — `client_id` for Tarantuverse feedings + molts

**Files:**
- Create: `apps/api/alembic/versions/cid_20261201_client_ids.py` (down_revision = current head; check `alembic heads`), `apps/api/app/utils/client_ids.py`, `apps/api/tests/test_client_ids_tv.py`
- Modify: `app/models/feeding_log.py`, `app/models/molt_log.py` (+ `models/shed_log.py`, `models/weight_log.py` columns — the migration adds all four now), `app/schemas/feeding.py` (`FeedingLogCreate`, `BulkFeedingRequest`), `app/schemas/molt.py` (`MoltLogCreate`), `app/routers/feedings.py` (`/tarantulas/{id}/feedings`, `/scorpions/…`, `/centipedes/…`, `/whip-spiders/…`, `/inverts/{id}/feedings`, `/inverts/bulk-feedings`), `app/routers/molts.py` (`/tarantulas|scorpions|centipedes|whip-spiders|inverts/{id}/molts`)

**Interfaces:**
- Produces: column `client_id UUID NULL` on `feeding_logs`, `molt_logs`, `shed_logs`, `weight_logs`, unique partial index `uq_<table>_client_id … WHERE client_id IS NOT NULL`.
- Produces: `utils/client_ids.py::find_replay(db, Model, client_id) -> Optional[row]` and `def check_replay(row, *, parent_attr: str, parent_id) -> None` (raises 409 `{"detail": "This entry was already saved for a different animal.", "code": "client_id_conflict"}` when the existing row's parent differs).
- Produces: create schemas accept `client_id: Optional[UUID] = None`; `BulkFeedingRequest.client_ids: Optional[Dict[UUID, UUID]] = None` (target id → client_id).
- Behaviour: with `client_id` and an existing row for the same parent → return that row, HTTP 200, same response model; access is checked first by the route's normal loader, so a stranger never learns the row exists. Concurrent duplicate → savepoint + IntegrityError → return the winner (reminder-action pattern).

- [ ] **Step 1: Failing tests** in `test_client_ids_tv.py`: `test_client_id_replay_returns_first_row` (POST twice same client_id → second 200, same id, one row); `test_replay_other_animal_409`; `test_no_client_id_unchanged` (two posts → two rows, 201 each); `test_replay_stranger_404` (other account, same client_id → 404 from the loader); `test_bulk_client_ids_dedupe_per_animal` (bulk replay → no new rows, per-animal results unchanged); `test_molt_client_id_replay` (also asserts instar count moves once); `test_concurrent_same_client_id_one_row`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Migration + models + schemas + helper + routes. Migration upgrade/downgrade on the test DB.
- [ ] **Step 4:** Run new file + `test_feeding*`, `test_molt*`, `test_reminder_actions.py`, `test_tv_closed_inverts.py`, `test_instar*.py`, `test_premolt_final_fixes.py` → PASS.
- [ ] **Step 5:** Snapshot.

### Task 2: API — `client_id` for Herpetoverse feedings, quick-feed, bulk, sheds, weights

**Files:**
- Modify: `app/schemas/feeding.py` (`AnimalBulkFeedingRequest.client_ids`, new `QuickFeedRequest(client_id: Optional[UUID])` as an optional body), `app/routers/feedings.py` (`/animals/{id}/feedings`, `/animals/{id}/quick-feed`), `app/routers/animals.py` (`/animals/bulk-feedings`), `app/schemas/shed_log.py` + `app/routers/sheds.py` (`POST /animals/{id}/sheds`), `app/schemas/weight_log.py` + `app/routers/weight_logs.py` (`POST /animals/{id}/weight-logs`)
- Test: `apps/api/tests/test_client_ids_hv.py`

**Interfaces:** Consumes Task 1's helper and columns. Quick-feed with no body behaves exactly as today.

- [ ] **Step 1: Failing tests:** replay returns first row for feeding, quick-feed, shed, weight; quick-feed without body unchanged; bulk replay per animal; replay to another animal 409; closed animal still 409 on first send.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** New file + `test_hv_*` feeding/shed/weight/reminder tests + `test_access_policies.py` → PASS. **Step 5:** Snapshot.

> **Release checkpoint A (Cory):** push API; nothing visible changes. Confirm on Render that old app builds still log normally.

### Task 3: Shared offline libs — detection, cache store, age copy (both apps)

**Files:**
- Create (TV): `apps/mobile/src/lib/offline/detect.ts`, `cache.ts`, `copy.ts`, `routes.ts`, `__tests__/offline.test.ts`; (HV) the same under `apps/mobile-herpetoverse/src/lib/offline/`
- Create: `apps/api/tests/test_offline_libs_in_sync.py`

**Interfaces (identical in both copies below the marker; `routes.ts` is per app, above-the-marker only):**
- `isOfflineError(err: unknown): boolean` — true for axios error with no response, `ECONNABORTED`/timeout, status 502/503/504, or `err.offlineSimulated === true`.
- `retryClass(err: unknown): 'retry' | 'hold' | 'reject'` — per Global Constraints.
- `formatCacheAge(ms: number): string` — exact copy rules above.
- `createCacheStore(storage: KVStorage, opts: { accountId: string; app: 'tv' | 'hv'; maxEntries: number }) => { get(key: QueryKey): Promise<CacheEntry | null>; set(key, data, at: number): Promise<void>; clearAccount(accountId): Promise<void> }` with LRU eviction; `QueryKey = readonly (string | number)[]`; `CacheEntry = { data: unknown; at: number }`.
- `routes.ts`: `keyForRequest(method: string, url: string, params?: object): QueryKey | null` — returns a TanStack-style key for allow-listed GETs only (null = not cached). TV allow-list = every GET issued by `app/(tabs)/index.tsx`, `app/(tabs)/collection.tsx`, `app/(tabs)/feeding.tsx`, `app/invert/[id].tsx`, `app/species/[id].tsx`, `app/invert-species/[id].tsx`; HV = `app/(tabs)/dashboard.tsx`, `app/(tabs)/index.tsx`, `app/feeding-day.tsx`, `src/screens/AnimalDetailScreen.tsx`, the species care-sheet screen under `app/species`. Builder reads each screen and lists its GETs.

- [ ] **Step 1: Failing jest tests:** detect (each class), `formatCacheAge` (0 s, 59 s, 61 s, 59 min, 2 h, 1 day, 3 days), cache per account (`cache is per account` — set as A, get as B → null), LRU eviction, `clearAccount`, `keyForRequest` returns null for non-allow-listed and for non-GET.
- [ ] **Step 2:** FAIL. **Step 3:** Implement both copies + sync test. **Step 4:** jest both apps + sync test → PASS. **Step 5:** Snapshot.

### Task 4: TV mobile — read cache, offline bar, "Not available offline", simulate switch

**Files:**
- Modify: `apps/mobile/src/services/api.ts` (request interceptor tags `offlineSimulated` when the switch is on; response interceptor stores allow-listed GET successes; error interceptor resolves allow-listed GETs from the cache with `response.fromCache = { at }`), `src/contexts/AuthContext.tsx` (clear the account's cache on logout/delete), the six screens in Task 3's TV list, `app/admin/settings.tsx` (admin-only "Simulate offline" switch, stored in AsyncStorage `offline_simulate_v1`)
- Create: `src/lib/offline/state.ts` (`useScreenOffline(): { markFromCache(at: number): void; reset(): void; offlineSince: number | null }`), `src/components/OfflineBar.tsx`, `src/components/NotAvailableOffline.tsx`, `src/lib/__tests__/api-cache.test.ts`, `src/contexts/__tests__/auth-offline.test.ts`

- [ ] **Step 1: Failing tests:** `online GET never reads the cache`; `offline allow-listed GET resolves from cache with fromCache.at`; `offline non-allow-listed GET still rejects`; `401 is not served from cache`; `network failure on /auth/me keeps the session`; `logout clears this account's cache`.
- [ ] **Step 2:** FAIL. **Step 3:** Implement; each screen shows `OfflineBar` when any of its data came from cache (oldest age) and `NotAvailableOffline` instead of an error/spinner when nothing is cached.
- [ ] **Step 4:** tsc, jest, design-token gate, `pnpm run check:bundle` → PASS. **Step 5:** Snapshot.

### Task 5: HV mobile — same as Task 4

**Files:** HV equivalents: `apps/mobile-herpetoverse/src/services/api.ts`, `src/contexts/AuthContext.tsx`, the five screens in Task 3's HV list, the HV admin/settings screen for the switch, new `src/lib/offline/state.ts`, `src/components/OfflineBar.tsx`, `src/components/NotAvailableOffline.tsx`, tests mirroring Task 4.

- [ ] Steps as Task 4 (same test names). **Snapshot.**

> **Release checkpoint B (Cory):** OTA TV, test on a phone (airplane mode + Simulate offline), then OTA HV and test.

### Task 6: Shared outbox core (both apps)

**Files:**
- Create (both copies, marker-shared): `src/lib/offline/outbox.ts`, `__tests__/outbox.test.ts`; extend `test_offline_libs_in_sync.py`.

**Interfaces:**
- `type OutboxEntry = { id: string /* = client_id, uuid v4 */; accountId: string; app: 'tv' | 'hv'; mutationKey: readonly string[] /* e.g. ['feeding','create'] */; animalId: string; variables: { path: string; body: Record<string, unknown> }; createdAt: number; attempts: number; nextTryAt: number; lastError?: string }`
- `createOutbox(storage: KVStorage, now: () => number) => { add(e: Omit<OutboxEntry,'attempts'|'nextTryAt'>): Promise<void>; list(accountId: string): Promise<OutboxEntry[]>; rejected(accountId: string): Promise<RejectedEntry[]>; dismiss(id: string): Promise<void>; flush(accountId: string, send: (e: OutboxEntry) => Promise<unknown>): Promise<{ sent: number; rejected: number; held: boolean }>; clearAccount(accountId: string): Promise<void> }` — `RejectedEntry = OutboxEntry & { message: string }`.
- Flush: oldest first, one at a time; `retryClass` decides; `hold` stops the flush and keeps everything; `retry` sets backoff (`nextTryAt = now + min(2^attempts × 15 s, 15 min)`) and continues with later entries; `reject` moves to rejected; only entries whose `accountId` matches are touched; a concurrent second flush is a no-op.
- `newClientId(): string` (uuid v4 via `expo-crypto` if already a dependency, else `Math.random`-based v4 — builder checks; no new native module).

- [ ] **Step 1: Failing jest tests:** `entries held for other account`; `401 holds entries`; `one rejected entry does not stop the queue`; `retry backoff`; `flush after timeout sends same client_id`; `oldest first`; `concurrent flush is a no-op`; `clearAccount removes only that account`.
- [ ] **Step 2–4:** FAIL → implement → PASS (jest both apps + sync test). **Step 5:** Snapshot.

### Task 7: TV mobile — feedings through the outbox

**Files:**
- Create: `apps/mobile/src/lib/offline/logs.ts` (`queueLog(kind: 'feeding' | 'molt', animalId: string, path: string, body: object): Promise<{ queued: boolean; result?: unknown }>` — adds `client_id`, posts with 8 s timeout, queues on offline), `src/lib/offline/usePendingLogs.ts` (`usePendingLogs(animalId?: string): { pending: OutboxEntry[]; rejected: RejectedEntry[]; dismiss(id): void }`), `src/components/OutboxNotice.tsx`, `src/lib/offline/flushTriggers.ts` (app open, AppState active, after any 2xx — via the api.ts response interceptor)
- Modify: feeding call sites — `app/(tabs)/collection.tsx`, `app/(tabs)/index.tsx`, `app/(tabs)/feeding.tsx` (bulk: online unchanged + `client_ids`; when offline queue one entry per animal on `/inverts/{id}/feedings`), `app/invert/add-feeding.tsx` + the feeding create helpers in `src/lib/inverts.ts` / `scorpions.ts` / `centipedes.ts` / `whip-spiders.ts` used by it, `src/components/FirstFeedingCard.tsx`, `app/shared/[ownerId].tsx`; pending display on Collection cards, Home lists, Feeding Day rows and `app/invert/[id].tsx` feeding history; `OutboxNotice` mounted on Home.
- Tests: `src/lib/offline/__tests__/logs.test.ts`

- Behaviour also owned here (and mirrored in Task 8): after a flush with `sent > 0`, emit `outbox:sent` so focused screens refetch (server recalculates due/premolt/reminders); account deletion (`DELETE /auth/me` in AuthContext) first runs one flush, then `clearAccount` on outbox and cache.

- [ ] **Step 1: Failing tests:** `online create posts immediately` (no queue, `client_id` present); `offline create queues and toasts`; `queued bulk splits per animal`; `pending accepted feeding hides due badge` (pure helper `isFedWhilePending(animalId, pending)`); `sent flush emits outbox:sent`; `account deletion flushes then clears`.
- [ ] **Step 2–4:** FAIL → implement → tsc, jest, token gate, check:bundle PASS. **Step 5:** Snapshot.

### Task 8: HV mobile — feedings through the outbox

**Files:** HV equivalents: `src/lib/offline/logs.ts`, `usePendingLogs.ts`, `flushTriggers.ts`, `components/OutboxNotice.tsx`; route `createFeeding`, `quickFeedAnimal`, `bulkFeedAnimals` in `src/lib/animals.ts` through `queueLog` (bulk split per animal on `/animals/{id}/feedings` when queued); callers `app/(tabs)/dashboard.tsx`, `app/(tabs)/index.tsx`, `app/feeding-day.tsx`, `src/components/FirstFeedingCard.tsx`, `src/components/reptile-detail/FeedingCard.tsx`, `src/screens/LogFeedingScreen.tsx`, `app/shared/[ownerId].tsx`; pending display on dashboard, reptiles list, Feeding Day, animal detail.

- [ ] Steps as Task 7 (same test names). **Snapshot.**

> **Release checkpoint C (Cory):** OTA both; test feed/refuse/Feeding Day offline, then back online; check one row each in the app.

### Task 9: Molts (TV), sheds and weights (HV) through the outbox

**Files:** TV `app/tarantula/add-molt.tsx`, `app/invert/add-molt.tsx` (+ molt create helpers in `src/lib/*`), molt history on `app/invert/[id].tsx`; HV `createShed`, `createWeightLog` in `src/lib/animals.ts`, `src/screens/LogShedScreen.tsx`, `src/screens/LogWeightScreen.tsx`, shed/weight lists on `AnimalDetailScreen`. Molt photos stay online-only (if a molt form has a photo, the photo step is skipped with `Not available offline` while the molt itself queues).

- [ ] **Step 1: Failing tests:** `offline molt queues`, `offline shed queues`, `offline weight queues`, `pending molt shows Waiting to send`. **Step 2–4:** FAIL → implement → all checks PASS both apps. **Step 5:** Snapshot.

> **Release checkpoint D (Cory):** OTA both; test molt / shed / weight offline.

### Task 10: TanStack Query foundation + pilot + ADR

**Files:**
- Modify: `apps/mobile/package.json`, `apps/mobile-herpetoverse/package.json` (add `@tanstack/react-query@^5`, `@tanstack/react-query-persist-client@^5`, `@tanstack/query-async-storage-persister@^5`), both `app/_layout.tsx` (one `QueryClient` + `PersistQueryClientProvider` with an AsyncStorage persister, key `rq_cache_v1`, cleared on logout), TV `app/invert-species/[id].tsx` and HV species care-sheet screen → `useQuery` with keys from `routes.ts`.
- Create: `docs/design/ADR-0NN-data-layer.md` (next free number): A-now / B-later, key naming = `routes.ts`, outbox entry = mutation shape, rule "new screens use TanStack Query; existing screens move when touched", how the A cache and the persister coexist.

- [ ] **Step 1:** Cory runs the install (the agent edits `package.json` only); then failing test `care sheet renders from persisted query offline`. **Step 2–4:** implement → tsc, jest, check:bundle (single React Native) PASS both apps. **Step 5:** Snapshot.

> **Release checkpoint E (Cory):** OTA both; open a care sheet, go offline, reopen it.

### Task 11: Docs, What's new, verification, final review

**Files:** `CLAUDE.md` bullet "Offline mode (2026-12-…)"; `apps/api/app/content/whats_new.json` entries for both apps dated the next Monday after checkpoint D (title ≤60, body ≤220, free, target `feeding_day`), e.g. title `Log feedings without a signal`.

- [ ] **Step 1:** Entries + bullet; `test_whats_new.py` + `test_whats_new_targets_in_sync.py` PASS.
- [ ] **Step 2: Full verification:** API suite in chunks; TV + HV mobile tsc + jest; token gate; check:bundle both; TV + HV web tsc (unchanged, sanity).
- [ ] **Step 3:** Snapshot, then the final whole-branch review.
