/**
 * The offline bar on TV Home must clear once the data on screen is all fresh
 * again (spec 2026-12-01 section 7: "Any 2xx clears the offline state").
 * Bug: "the app says I'm offline although everything else is working"
 * (outputs/sdd/offline/false-offline-investigation.md, test A).
 *
 * Real apiClient + interceptors with a fake transport and in-memory
 * AsyncStorage (as api-cache.test.ts), and the real useScreenOffline hook in
 * the slot harness from src/lib/offline/__tests__/state.test.ts (this app has
 * no renderer).
 */
import { AxiosError, type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios';

// babel-preset-expo turns process.env.EXPO_PUBLIC_* into this ESM module, which
// jest doesn't transform. Same values, plain CommonJS.
jest.mock('expo/virtual/env', () => ({ env: process.env }));

const mockStore = new Map<string, string>();
const mockFail = { get: false, set: false };
jest.mock('@react-native-async-storage/async-storage', () => {
  const api = {
    getItem: jest.fn(async (k: string) => {
      if (mockFail.get && k.startsWith('offline_cache_v1')) throw new Error('disk read failed');
      return mockStore.has(k) ? (mockStore.get(k) as string) : null;
    }),
    setItem: jest.fn(async (k: string, v: string) => {
      if (mockFail.set && k.startsWith('offline_cache_v1')) throw new Error('disk full');
      mockStore.set(k, v);
    }),
    removeItem: jest.fn(async (k: string) => {
      mockStore.delete(k);
    }),
    getAllKeys: jest.fn(async () => [...mockStore.keys()]),
    multiRemove: jest.fn(async (keys: string[]) => {
      for (const k of keys) mockStore.delete(k);
    }),
  };
  return { __esModule: true, default: api, ...api };
});

jest.mock('react', () => {
  const actual = jest.requireActual('react');
  const h: { slots: unknown[]; i: number } = { slots: [], i: 0 };
  (globalThis as any).__stateHarness = h;
  return {
    ...actual,
    useState: (init: unknown) => {
      const idx = h.i++;
      if (!(idx in h.slots)) h.slots[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      return [
        h.slots[idx],
        (v: unknown) => {
          // eslint-disable-next-line @typescript-eslint/ban-types
          h.slots[idx] = typeof v === 'function' ? (v as Function)(h.slots[idx]) : v;
        },
      ];
    },
    useRef: (init: unknown) => {
      const idx = h.i++;
      if (!(idx in h.slots)) h.slots[idx] = { current: init };
      return h.slots[idx];
    },
    // Callbacks are created once per mount, like the real hook (empty deps).
    useCallback: (fn: unknown, _deps: unknown[]) => {
      const idx = h.i++;
      if (!(idx in h.slots)) h.slots[idx] = fn;
      return h.slots[idx];
    },
  };
});

import { apiClient, API_BASE, setSimulateOffline } from '../../services/api';
import { cacheAtOf, markCached, useScreenOffline, type ScreenOffline } from '../offline/state';
import { createLoadGenerations, homeRefreshKind, keptOldFor, markIfCurrent, onLoggedRefreshKind } from '../home-refresh';

type Reply = { status: number; data: unknown } | 'network';
let replies: Record<string, Reply> = {};

const adapter: AxiosAdapter = async (config: InternalAxiosRequestConfig) => {
  const path = String(config.url).replace(API_BASE, '').split('?')[0];
  const r = replies[path] ?? { status: 404, data: { detail: 'Not Found' } };
  if (r === 'network') throw new AxiosError('Network Error', AxiosError.ERR_NETWORK, config);
  const response = { data: r.data, status: r.status, statusText: String(r.status), headers: {}, config };
  if (r.status >= 200 && r.status < 300) return response;
  throw new AxiosError(`Request failed with status code ${r.status}`, AxiosError.ERR_BAD_RESPONSE, config, null, response);
};

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => setTimeout(r, 0));
};

const harness = () => (globalThis as any).__stateHarness as { slots: unknown[]; i: number };

/** A fresh screen; `read()` re-renders and returns the hook's current value. */
function mountScreen() {
  const h = harness();
  h.slots = [];
  const read = () => {
    h.i = 0;
    return useScreenOffline();
  };
  read();
  return { read };
}

beforeAll(() => {
  apiClient.defaults.adapter = adapter;
});

beforeEach(async () => {
  mockStore.clear();
  mockFail.get = false;
  mockFail.set = false;
  replies = {};
  await setSimulateOffline(false);
  mockStore.set('user', JSON.stringify({ id: 'user-a', username: 'a' }));
  mockStore.set('auth_token', 'tok');
});

afterEach(() => {
  jest.restoreAllMocks();
});

const HOME_READS = ['/enclosures/', '/analytics/collection', '/inverts/', '/colonies/', '/feeder-colonies/'];
const TZ = { params: { tz_offset_minutes: 300 } };
/** Home sends the tz offset to these two only (index.tsx fetchDashboardData). */
const homeGet = (path: string) =>
  apiClient.get(path, path === '/enclosures/' || path === '/analytics/collection' ? TZ : undefined);

/**
 * Home's follow-on reads (index.tsx fetchAllFeedingStatuses +
 * fetchAllPremoltPredictions): kicked off by the full load, NOT awaited by it,
 * each carrying the generation of the load that started it. Their marks go
 * through markIfCurrent, the helper index.tsx uses, so a late answer from an
 * older load is dropped.
 */
async function homeFeedingStatus(offline: () => ScreenOffline, loads: ReturnType<typeof createLoadGenerations>, gen: number) {
  const res = await apiClient.get('/inverts/feeding-status', TZ).catch(() => null);
  markIfCurrent(loads, gen, offline(), res);
}
async function homePremolt(offline: () => ScreenOffline, loads: ReturnType<typeof createLoadGenerations>, gen: number) {
  const res = await apiClient.get('/premolt/dashboard').catch(() => null);
  markIfCurrent(loads, gen, offline(), res);
}

/**
 * Home's full load as far as the bar goes (index.tsx fetchDashboardData): the
 * five reads at once, then reset + mark, unless a newer full load began, then
 * the follow-on feeding-status and premolt reads (awaited here so a test can
 * look at the result; `followOns: false` leaves them out).
 * `shown` = which pieces were on screen before (for keptOld).
 */
async function homeFullLoad(
  offline: () => ScreenOffline,
  loads: ReturnType<typeof createLoadGenerations>,
  shown: Record<string, boolean> = {},
  opts: { followOns?: boolean } = {},
) {
  const gen = loads.start();
  let keptOld = false;
  const res = await Promise.all(
    HOME_READS.map((path) =>
      homeGet(path).catch((e) => {
        if (keptOldFor(e, !!shown[path])) keptOld = true;
        return null;
      }),
    ),
  );
  if (!loads.isCurrent(gen)) return gen;
  offline().reset({ keptOld });
  markCached(offline(), ...res);
  if (opts.followOns !== false) await Promise.all([homeFeedingStatus(offline, loads, gen), homePremolt(offline, loads, gen)]);
  return gen;
}

/** Home's light refresh (refreshWhoNeedsMe + fetchAllFeedingStatuses): marks only. */
async function homeLightRefresh(offline: () => ScreenOffline, loads: ReturnType<typeof createLoadGenerations>) {
  const gen = loads.current();
  const [stats, fs] = await Promise.all([
    apiClient.get('/analytics/collection', TZ).catch(() => null),
    apiClient.get('/inverts/feeding-status', TZ).catch(() => null),
  ]);
  if (!loads.isCurrent(gen)) return;
  markCached(offline(), stats, fs);
}

/** What Home does on a return to the tab, through the helper Home calls. */
async function homeFocus(
  offline: () => ScreenOffline,
  loads: ReturnType<typeof createLoadGenerations>,
  lastLoadedAt: number,
) {
  const kind = homeRefreshKind({ offlineSince: offline().offlineSince, lastLoadedAt, now: Date.now() });
  if (kind === 'full') await homeFullLoad(offline, loads, Object.fromEntries(HOME_READS.map((p) => [p, true])));
  if (kind === 'light') await homeLightRefresh(offline, loads);
  return kind;
}

const onlineReplies = () => {
  for (const path of HOME_READS) replies[path] = { status: 200, data: [] };
  replies['/inverts/feeding-status'] = { status: 200, data: [] };
  replies['/premolt/dashboard'] = { status: 200, data: { predictions: [] } };
};

test('Home: a return to the tab answered online clears the bar a dropped side read lit (test A)', async () => {
  let now = 1_700_000_000_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);

  // Earlier session: Home loaded online, so the phone has copies.
  onlineReplies();
  for (const path of HOME_READS) await homeGet(path);
  await settle();

  // 3 h later, Home's mount load: the API is up, but ONE request is dropped
  // (twice: the retry from api.ts fails too), so its copy answers.
  now += 3 * 3600_000;
  replies['/feeder-colonies/'] = 'network';
  const { read } = mountScreen();
  const loads = createLoadGenerations();
  await homeFullLoad(read, loads);
  const lastLoadedAt = now;
  expect(read().offlineSince).toBe(now - 3 * 3600_000);

  // 61 s later Home is refocused and everything answers ONLINE.
  now += 61_000;
  onlineReplies();
  expect(await homeFocus(read, loads, lastLoadedAt)).toBe('full');
  await settle();

  // Spec section 7: "Any 2xx clears the offline state."
  expect(read().offlineSince).toBeNull();
});

test('Home: the bar stays while a piece on screen still comes from the copy', async () => {
  let now = 1_700_000_000_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  onlineReplies();
  for (const path of HOME_READS) await homeGet(path);
  await settle();
  const copiedAt = now;

  now += 3600_000;
  replies['/feeder-colonies/'] = 'network';
  const { read } = mountScreen();
  const loads = createLoadGenerations();
  await homeFullLoad(read, loads);
  const lastLoadedAt = now;

  // Refocused: the same read is still dropped, so the full reload keeps the bar.
  now += 61_000;
  expect(await homeFocus(read, loads, lastLoadedAt)).toBe('full');
  expect(read().offlineSince).toBe(copiedAt);
});

test('Home: with no bar, a return to the tab is still the light refresh (online behaviour unchanged)', () => {
  expect(homeRefreshKind({ offlineSince: null, lastLoadedAt: 1_000, now: 1_000 + 61_000 })).toBe('light');
  expect(homeRefreshKind({ offlineSince: null })).toBe('light'); // outbox refetch: no gap
  expect(homeRefreshKind({ offlineSince: 5, lastLoadedAt: 1_000, now: 1_000 + 30_000 })).toBe('none'); // < 1 min
  expect(homeRefreshKind({ offlineSince: 5, lastLoadedAt: 0, now: 99_999_999 })).toBe('none'); // mount load still running
  expect(homeRefreshKind({ offlineSince: 5 })).toBe('full'); // outbox refetch with the bar showing
});

test('Home: a light refresh answered from the copy lights the bar; the next return clears it', async () => {
  let now = 1_700_000_000_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  onlineReplies();
  const { read } = mountScreen();
  const loads = createLoadGenerations();
  await homeFullLoad(read, loads);
  await apiClient.get('/inverts/feeding-status', TZ); // the widget's read, not awaited by the full load
  await settle();
  let lastLoadedAt = now;
  expect(read().offlineSince).toBeNull();

  now += 61_000;
  replies['/inverts/feeding-status'] = 'network';
  expect(await homeFocus(read, loads, lastLoadedAt)).toBe('light');
  lastLoadedAt = now;
  expect(read().offlineSince).toBe(1_700_000_000_000);

  now += 61_000;
  onlineReplies();
  expect(await homeFocus(read, loads, lastLoadedAt)).toBe('full');
  expect(read().offlineSince).toBeNull();
});

test("Home: keptOld only for a piece that is really on screen (a failed read that never loaded isn't old data)", () => {
  const offlineErr = new AxiosError('Network Error', AxiosError.ERR_NETWORK);
  expect(keptOldFor(offlineErr, true)).toBe(true);
  expect(keptOldFor(offlineErr, false)).toBe(false);
  const serverErr = new AxiosError('boom', AxiosError.ERR_BAD_RESPONSE, undefined, null, {
    status: 500, statusText: '500', headers: {}, config: {} as InternalAxiosRequestConfig, data: '',
  });
  expect(keptOldFor(serverErr, true)).toBe(false);
});

test('Home: a late cached answer from an older load cannot re-light the bar a newer load cleared (generation guard)', async () => {
  let now = 1_700_000_000_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  onlineReplies();
  await apiClient.get('/inverts/feeding-status', TZ); // the phone has a copy of it
  await settle();
  const copiedAt = now;

  now += 3600_000;
  const { read } = mountScreen();
  const loads = createLoadGenerations();
  // Load N's not-awaited feeding-status read is dropped, and so is its retry
  // ~300 ms later, so it ends up answered from the copy, late...
  const genN = loads.start();
  replies['/inverts/feeding-status'] = 'network';
  const lateFs = apiClient.get('/inverts/feeding-status', TZ);
  // ...after load N+1 (everything online; it does not read feeding-status
  // itself here) has already reset the bar.
  for (const path of HOME_READS) replies[path] = { status: 200, data: [] };
  await homeFullLoad(read, loads, {}, { followOns: false });
  expect(read().offlineSince).toBeNull();

  const res = await lateFs;
  expect(cacheAtOf(res)).toBe(copiedAt); // really the cached copy
  expect(loads.isCurrent(genN)).toBe(false);

  // The guarded mark (what index.tsx does) leaves the bar off...
  expect(markIfCurrent(loads, genN, read(), res)).toBe(false);
  expect(read().offlineSince).toBeNull();
  // ...where an unguarded mark would have lit it over fresh data.
  markCached(read(), res);
  expect(read().offlineSince).toBe(copiedAt);
});

test('Home: the follow-on feeding-status and premolt reads count: a copy answer keeps the bar, the next full load clears it', async () => {
  let now = 1_700_000_000_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  onlineReplies();
  await apiClient.get('/inverts/feeding-status', TZ); // the phone's copies
  await apiClient.get('/premolt/dashboard');
  await settle();
  const copiedAt = now;

  now += 3600_000;
  replies['/premolt/dashboard'] = 'network'; // the side read, dropped twice
  const { read } = mountScreen();
  const loads = createLoadGenerations();
  await homeFullLoad(read, loads);
  const lastLoadedAt = now;
  expect(read().offlineSince).toBe(copiedAt);

  now += 61_000;
  onlineReplies();
  expect(await homeFocus(read, loads, lastLoadedAt)).toBe('full');
  expect(read().offlineSince).toBeNull();
});

test("Home: Feeding 'logged' from the first-feeding card clears a lit bar when answered online (and stays the light status read otherwise)", async () => {
  expect(onLoggedRefreshKind(null)).toBe('status');
  expect(onLoggedRefreshKind(1_700_000_000_000)).toBe('full');

  let now = 1_700_000_000_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  onlineReplies();
  for (const path of HOME_READS) await homeGet(path);
  await settle();
  now += 3600_000;
  replies['/feeder-colonies/'] = 'network';
  const { read } = mountScreen();
  const loads = createLoadGenerations();
  await homeFullLoad(read, loads);
  expect(read().offlineSince).not.toBeNull();

  // The keeper logs a first feeding; everything answers online now.
  onlineReplies();
  if (onLoggedRefreshKind(read().offlineSince) === 'full') await homeFullLoad(read, loads, Object.fromEntries(HOME_READS.map((p) => [p, true])));
  else await homeFeedingStatus(read, loads, loads.current());
  expect(read().offlineSince).toBeNull();
});
